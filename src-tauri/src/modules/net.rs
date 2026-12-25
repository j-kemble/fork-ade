// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{FutureExt, Stream, StreamExt};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Response, StatusCode, Url};
use serde::Serialize;
use tauri::ipc::{Channel, Response as IpcResponse};
use tokio::sync::{watch, Semaphore};

use super::cancel::{EarlyCancels, MAX_ID_BYTES};

const MAX_REDIRECTS: usize = 10;

const HEADER_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_HEADER_TIMEOUT_MS: u64 = 300_000;
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const BODY_CAP: usize = 16 * 1024 * 1024;
const STREAM_BODY_CAP: usize = 64 * 1024 * 1024;
const STREAM_TOTAL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const REQUEST_BODY_CAP: usize = 32 * 1024 * 1024;
const BLOCKING_DECODE_BYTES: usize = 256 * 1024;
// Chunks of base64 between cancellation checks: 16 KiB of input.
const DECODE_CHECK_CHUNKS: usize = 4 * 1024;
static BASE64_DECODES: Semaphore = Semaphore::const_new(4);
const COALESCE_BYTES: usize = 16 * 1024;
const MAX_STREAM_FRAMES: usize = 500_000;
const MAX_HEAD_BYTES: usize = 256 * 1024;
const MAX_RESPONSE_HEADERS: usize = 256;
const MAX_REQUEST_HEADERS: usize = 128;
const MAX_REQUEST_HEADER_BYTES: usize = 64 * 1024;
const MAX_IN_FLIGHT: usize = 64;
const MAX_IN_FLIGHT_BYTES: usize = 128 * 1024 * 1024;
const DNS_QUEUE_TIMEOUT: Duration = Duration::from_secs(5);
const DNS_TIMEOUT: Duration = Duration::from_secs(10);
const DNS_ORPHAN_CAP: usize = 64;
const BASE64_QUEUE_TIMEOUT: Duration = Duration::from_secs(30);
static DNS_LOOKUPS: DnsLimits = DnsLimits::new(16);
static CLIENT_BUILDS: Semaphore = Semaphore::const_new(4);
const MAX_CLIENTS: usize = 16;
const CANCELLED: &str = "request cancelled";
const STREAM_EXPIRED: &str = "HTTP stream exceeded 15 minutes";

type CachedClient = (ClientKey, Instant, Client);

#[derive(Default)]
pub struct NetState {
    in_flight: Mutex<Flights>,
    clients: Mutex<Vec<CachedClient>>,
    buffered_bytes: Arc<AtomicUsize>,
}

/// A share of `MAX_IN_FLIGHT_BYTES`, given back on drop.
#[derive(Debug)]
struct ByteReservation {
    total: Arc<AtomicUsize>,
    bytes: usize,
}

impl ByteReservation {
    fn grow(&mut self, bytes: usize) -> Result<(), String> {
        self.total
            .try_update(Ordering::AcqRel, Ordering::Acquire, |previous| {
                previous
                    .checked_add(bytes)
                    .filter(|&next| next <= MAX_IN_FLIGHT_BYTES)
            })
            .map_err(|_| "HTTP proxy memory budget exceeded".to_string())?;
        self.bytes += bytes;
        Ok(())
    }

    fn shrink_to(&mut self, bytes: usize) {
        let excess = self.bytes.saturating_sub(bytes);
        self.total.fetch_sub(excess, Ordering::AcqRel);
        self.bytes -= excess;
    }
}

impl Drop for ByteReservation {
    fn drop(&mut self) {
        self.shrink_to(0);
    }
}

#[derive(Default)]
struct Flights {
    active: HashMap<String, watch::Sender<bool>>,
    active_count: usize,
    early: EarlyCancels,
}

#[derive(PartialEq, Eq)]
struct ClientKey {
    host: String,
    ips: Vec<IpAddr>,
    timeout: Option<Duration>,
}

struct Flight<'a> {
    state: &'a NetState,
    id: Option<String>,
    receiver: watch::Receiver<bool>,
    _sender: Option<watch::Sender<bool>>,
}

impl NetState {
    fn register(&self, id: Option<String>) -> Result<Flight<'_>, String> {
        if id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > MAX_ID_BYTES)
        {
            return Err("invalid request ID".into());
        }
        let (sender, receiver) = watch::channel(false);
        let mut sender = Some(sender);
        let mut flights = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        if id
            .as_ref()
            .is_some_and(|id| flights.active.contains_key(id))
        {
            return Err("duplicate request ID".into());
        }
        if flights.active_count >= MAX_IN_FLIGHT {
            return Err("too many concurrent HTTP requests".into());
        }
        if let Some(id) = &id {
            let registered = sender.take().unwrap();
            if flights.early.take(id) {
                let _ = registered.send(true);
            }
            flights.active.insert(id.clone(), registered);
        }
        flights.active_count += 1;
        Ok(Flight {
            state: self,
            id,
            receiver,
            _sender: sender,
        })
    }

    fn cancel(&self, id: String) {
        if id.len() > MAX_ID_BYTES {
            return;
        }
        let evicted = {
            let mut flights = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sender) = flights.active.get(&id) {
                let _ = sender.send(true);
                false
            } else {
                flights.early.record(id)
            }
        };
        if evicted {
            log::warn!("too many early HTTP cancellations, dropping the oldest one");
        }
    }

    fn reserve(&self, bytes: usize) -> Result<ByteReservation, String> {
        let mut reservation = ByteReservation {
            total: self.buffered_bytes.clone(),
            bytes: 0,
        };
        reservation.grow(bytes)?;
        Ok(reservation)
    }

    async fn client(
        &self,
        url: &Url,
        mut ips: Vec<IpAddr>,
        timeout: Option<Duration>,
    ) -> Result<Client, String> {
        ips.sort_unstable();
        ips.dedup();
        let key = ClientKey {
            host: url.host_str().ok_or("missing host")?.to_ascii_lowercase(),
            ips,
            timeout,
        };
        if let Some(client) = cached_client(
            &mut self.clients.lock().unwrap_or_else(|e| e.into_inner()),
            &key,
        ) {
            return Ok(client);
        }
        let _build = CLIENT_BUILDS.acquire().await.map_err(|e| e.to_string())?;
        if let Some(client) = cached_client(
            &mut self.clients.lock().unwrap_or_else(|e| e.into_inner()),
            &key,
        ) {
            return Ok(client);
        }
        // Building loads TLS roots, so it must not block an async worker.
        let ips = key.ips.clone();
        let client = tokio::task::spawn_blocking(move || hop_client(ips, timeout))
            .await
            .map_err(|e| e.to_string())??;
        Ok(self.insert_client(key, client))
    }

    /// Returns the client another task cached meanwhile, if there is one.
    fn insert_client(&self, key: ClientKey, client: Client) -> Client {
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = cached_client(&mut clients, &key) {
            return existing;
        }
        if clients.len() >= MAX_CLIENTS {
            clients.remove(0);
        }
        clients.push((key, Instant::now(), client.clone()));
        client
    }
}

fn cached_client(clients: &mut Vec<CachedClient>, key: &ClientKey) -> Option<Client> {
    clients.retain(|(_, created, _)| created.elapsed() < HEADER_TIMEOUT);
    let index = clients.iter().position(|(cached, _, _)| cached == key)?;
    let entry = clients.remove(index);
    let client = entry.2.clone();
    clients.push(entry);
    Some(client)
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        let mut flights = self
            .state
            .in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(id) = &self.id {
            flights.active.remove(id);
        }
        flights.active_count -= 1;
    }
}

async fn cancelled(receiver: &mut watch::Receiver<bool>) {
    let _ = receiver.wait_for(|value| *value).await;
}

#[tauri::command]
pub fn ai_http_cancel(state: tauri::State<'_, NetState>, request_id: String) {
    state.cancel(request_id);
}

const HEADER_BLOCKLIST: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "transfer-encoding",
    "upgrade",
    "trailer",
    "expect",
];

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum IpKind {
    Public,
    Private,
    Loopback,
    Blocked,
}

fn ip_kind(ip: IpAddr) -> IpKind {
    use IpKind::{Blocked, Loopback, Private, Public};

    match ip {
        IpAddr::V4(ip) => match ip.octets() {
            [0, 0, 0, 0] | [127, ..] => Loopback,
            [0, ..] | [169, 254, ..] => Blocked,
            // Private opt-in must still block Alibaba metadata and Azure WireServer.
            [100, 100, 100, 200] | [168, 63, 129, 16] => Blocked,
            [10, ..]
            | [172, 16..=31, ..]
            | [192, 168, ..]
            | [100, 64..=127, ..]
            | [198, 18..=19, ..] => Private,
            [192, 0, 0 | 2, _]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
            | [192, 88, 99, _]
            | [224..=255, ..] => Blocked,
            _ => Public,
        },
        IpAddr::V6(ip) => {
            if ip.is_unspecified() || ip.is_loopback() {
                return Loopback;
            }
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return ip_kind(mapped.into());
            }
            match ip.segments() {
                [0x64, 0xff9b, 0, 0, 0, 0, high, low] => {
                    let [a, b] = high.to_be_bytes();
                    let [c, d] = low.to_be_bytes();
                    ip_kind(Ipv4Addr::new(a, b, c, d).into())
                }
                [0x64, 0xff9b, 1, ..] | [0xfe80..=0xfebf, ..] => Blocked,
                // Private opt-in must still block AWS, GCP, Oracle, and Scaleway metadata.
                [0xfd00, 0xec2, ..]
                | [0xfd20, 0xce, 0, 0, 0, 0, 0, 0x254]
                | [0xfd00, 0xc1, 0, 0, 0, 0, 0xa9fe, 0xa9fe]
                | [0xfd00, 0x42, 0, 0, 0, 0, 0, 0x42] => Blocked,
                [0xfc00..=0xfdff, ..] | [0xfec0..=0xfeff, ..] => Private,
                [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x3fff, 0..=0xfff, ..] | [0x2002, ..] => Blocked,
                [first, ..] if first & 0xe000 == 0x2000 => Public,
                _ => Blocked,
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Target {
    Name(String),
    Ip(IpAddr),
}

fn extract_target(url: &Url) -> Result<Target, String> {
    if let Some(domain) = url.domain() {
        return Ok(Target::Name(domain.to_string()));
    }
    let host = url.host_str().ok_or("missing host")?;
    let literal = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    literal
        .parse()
        .map(Target::Ip)
        .map_err(|_| "invalid IP literal".into())
}

fn is_blocked_host_name(host: &str) -> bool {
    let normalized = host.trim_end_matches('.').to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "" | "metadata"
            | "metadata.google.internal"
            | "metadata.goog"
            | "metadata.azure.com"
            | "instance-data"
            | "instance-data.ec2.internal"
    )
}

fn validate_url(url: &Url) -> Result<Target, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("scheme not allowed".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("userinfo in url is not allowed".into());
    }
    let target = extract_target(url)?;
    if let Target::Name(name) = &target {
        if is_blocked_host_name(name) {
            return Err(format!("host not allowed: {name}"));
        }
    }
    Ok(target)
}

fn vet_addresses(
    ips: Vec<IpAddr>,
    host_label: &str,
    allow_private: bool,
) -> Result<Vec<IpAddr>, String> {
    if ips.is_empty() {
        return Err("dns: no addresses".into());
    }
    if ips.iter().any(|&ip| ip_kind(ip) == IpKind::Blocked) {
        return Err(format!("host not allowed: {host_label}"));
    }
    if !allow_private
        && ips
            .iter()
            .any(|&ip| matches!(ip_kind(ip), IpKind::Loopback | IpKind::Private))
    {
        return Err(format!(
            "host {host_label} resolves to a private/loopback address; this endpoint requires explicit opt-in"
        ));
    }
    Ok(ips)
}

fn sanitize_headers(headers: Option<HashMap<String, String>>) -> Result<HeaderMap, String> {
    let mut map = HeaderMap::new();
    let Some(h) = headers else { return Ok(map) };
    if h.len() > MAX_REQUEST_HEADERS {
        return Err("too many HTTP request headers".into());
    }
    if h.iter().map(|(k, v)| k.len() + v.len()).sum::<usize>() > MAX_REQUEST_HEADER_BYTES {
        return Err("HTTP request headers exceed 64 KiB".into());
    }
    for (k, v) in h {
        let lower = k.to_ascii_lowercase();
        if HEADER_BLOCKLIST.contains(&lower.as_str()) {
            return Err(format!("header not allowed: {k}"));
        }
        if v.as_bytes().iter().any(|b| matches!(b, 0 | b'\r' | b'\n')) {
            return Err(format!("header value contains control bytes: {k}"));
        }
        let name = HeaderName::from_bytes(k.as_bytes()).map_err(|e| e.to_string())?;
        let value = HeaderValue::from_str(&v).map_err(|e| e.to_string())?;
        map.insert(name, value);
    }
    Ok(map)
}

struct OutboundRequest {
    method: Method,
    url: Url,
    headers: HeaderMap,
    body: Option<Bytes>,
    reservation: Option<ByteReservation>,
}

fn parse_method(method: &str) -> Result<Method, String> {
    match method {
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" => {
            Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())
        }
        _ => Err("HTTP method not allowed".into()),
    }
}

fn parse_request(
    url: &str,
    method: &str,
    headers: Option<HashMap<String, String>>,
    body: Option<Vec<u8>>,
) -> Result<OutboundRequest, String> {
    Ok(OutboundRequest {
        url: Url::parse(url).map_err(|e| format!("invalid url: {e}"))?,
        method: parse_method(method)?,
        headers: sanitize_headers(headers)?,
        body: body.map(Bytes::from),
        reservation: None,
    })
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
}

fn redirect_target(
    status: StatusCode,
    headers: &HeaderMap,
    current: &Url,
) -> Result<Option<Url>, String> {
    if !is_redirect(status) {
        return Ok(None);
    }
    let Some(location) = headers.get("location") else {
        return Ok(None);
    };
    let location =
        std::str::from_utf8(location.as_bytes()).map_err(|_| "invalid redirect location")?;
    current
        .join(location)
        .map(Some)
        .map_err(|_| "invalid redirect location".into())
}

fn check_redirect(current: &Url, next: &Url) -> Result<(), String> {
    if current.scheme() == "https" && next.scheme() == "http" {
        return Err("https to http redirect is not allowed".into());
    }
    validate_url(next)?;
    Ok(())
}

fn next_allow_private(allow_private: bool, vetted_ips: &[IpAddr]) -> bool {
    allow_private && vetted_ips.iter().all(|&ip| ip_kind(ip) != IpKind::Public)
}

fn redirect_drops_body(status: StatusCode, method: &Method) -> bool {
    status == StatusCode::SEE_OTHER
        || (matches!(status, StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND)
            && method == Method::POST)
}

fn check_body_replay(req: &OutboundRequest, status: StatusCode, next: &Url) -> Result<(), String> {
    if req.body.is_some()
        && !redirect_drops_body(status, &req.method)
        && req.url.origin() != next.origin()
    {
        return Err("cross-origin redirect of a request body is not allowed".into());
    }
    Ok(())
}

fn apply_redirect(req: &mut OutboundRequest, status: StatusCode, next: Url) {
    if req.url.origin() != next.origin() {
        req.headers.retain(|name, _| {
            matches!(
                name.as_str(),
                "accept" | "accept-language" | "content-type" | "content-encoding" | "user-agent"
            )
        });
    }
    if redirect_drops_body(status, &req.method) {
        if req.method != Method::HEAD {
            req.method = Method::GET;
        }
        req.body = None;
        req.reservation = None;
        for name in [
            "content-type",
            "content-encoding",
            "content-language",
            "content-location",
        ] {
            req.headers.remove(name);
        }
    }
    req.url = next;
}

struct PinnedResolver(Vec<IpAddr>);

impl Resolve for PinnedResolver {
    fn resolve(&self, _: Name) -> Resolving {
        let ips = self.0.clone().into_iter();
        Box::pin(async move { Ok(Box::new(ips.map(|ip| SocketAddr::new(ip, 0))) as Addrs) })
    }
}

fn hop_client(addrs: Vec<IpAddr>, total_timeout: Option<Duration>) -> Result<Client, String> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .dns_resolver(Arc::new(PinnedResolver(addrs)));
    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|e| e.to_string())
}

type LookupFn = fn(&str) -> std::io::Result<Vec<IpAddr>>;

fn system_lookup(host: &str) -> std::io::Result<Vec<IpAddr>> {
    (host, 0u16)
        .to_socket_addrs()
        .map(|addrs| addrs.map(|addr| addr.ip()).collect())
}

struct DnsLimits {
    permits: Semaphore,
    orphans: AtomicUsize,
}

impl DnsLimits {
    const fn new(permits: usize) -> Self {
        Self {
            permits: Semaphore::const_new(permits),
            orphans: AtomicUsize::new(0),
        }
    }
}

/// Holds a reserved lookup slot until the blocking thread exits.
struct LookupSlot(&'static DnsLimits);

impl Drop for LookupSlot {
    fn drop(&mut self) {
        self.0.orphans.fetch_sub(1, Ordering::AcqRel);
    }
}

// A hung getaddrinfo call cannot be interrupted. Its permit is released when
// the caller stops waiting, and a separate atomically reserved slot limits the
// total threads left behind.
async fn bounded_lookup(
    name: String,
    lookup: LookupFn,
    limits: &'static DnsLimits,
    limit: Duration,
) -> Result<Vec<IpAddr>, String> {
    let _permit = tokio::time::timeout(DNS_QUEUE_TIMEOUT, limits.permits.acquire())
        .await
        .map_err(|_| "dns: too many lookups in progress")?
        .map_err(|e| e.to_string())?;
    limits
        .orphans
        .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
            (count < DNS_ORPHAN_CAP).then_some(count + 1)
        })
        .map_err(|_| "dns: too many stalled lookups".to_string())?;
    let slot = LookupSlot(limits);
    let abandoned = SetOnDrop(Arc::default());
    let flag = abandoned.0.clone();
    let task = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        if flag.load(Ordering::Acquire) {
            return Ok(Vec::new());
        }
        lookup(&name)
    });
    tokio::time::timeout(limit, task)
        .await
        .map_err(|_| "dns: lookup timed out")?
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("dns: {e}"))
}

async fn resolve_vetted(
    url: &Url,
    allow_private: bool,
    lookup: LookupFn,
) -> Result<Vec<IpAddr>, String> {
    let target = validate_url(url)?;
    let ips = match target {
        Target::Ip(ip) => vec![ip],
        Target::Name(name) => bounded_lookup(name, lookup, &DNS_LOOKUPS, DNS_TIMEOUT).await?,
    };
    vet_addresses(ips, url.host_str().ok_or("missing host")?, allow_private)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RedirectMode {
    Follow,
    Manual,
    Error,
}

fn redirect_mode(mode: Option<&str>) -> Result<RedirectMode, String> {
    match mode {
        None | Some("follow") => Ok(RedirectMode::Follow),
        Some("manual") => Ok(RedirectMode::Manual),
        Some("error") => Ok(RedirectMode::Error),
        Some(_) => Err("invalid redirect mode".into()),
    }
}

#[derive(Clone, Copy)]
struct RequestPolicy {
    loopback_only: bool,
    redirect: RedirectMode,
    total_timeout: Option<Duration>,
    header_timeout: Duration,
}

impl Default for RequestPolicy {
    fn default() -> Self {
        Self {
            loopback_only: false,
            redirect: RedirectMode::Follow,
            total_timeout: None,
            header_timeout: HEADER_TIMEOUT,
        }
    }
}

fn header_timeout(override_ms: Option<u64>) -> Duration {
    override_ms.map_or(HEADER_TIMEOUT, |ms| {
        Duration::from_millis(ms.clamp(1, MAX_HEADER_TIMEOUT_MS))
    })
}

async fn await_headers<T>(
    timeout: Duration,
    response: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(timeout, response)
        .await
        .map_err(|_| "HTTP response headers timed out".to_string())?
}

#[cfg(test)]
async fn send_following(
    req: OutboundRequest,
    allow_private: bool,
    lookup: LookupFn,
) -> Result<Response, String> {
    let state = NetState::default();
    let mut flight = state.register(None)?;
    send_vetted(
        req,
        allow_private,
        lookup,
        &state,
        RequestPolicy::default(),
        &mut flight.receiver,
    )
    .await
    .map(|(response, _)| response)
}

/// Also returns whether any redirect was followed.
async fn send_vetted(
    mut req: OutboundRequest,
    mut allow_private: bool,
    lookup: LookupFn,
    state: &NetState,
    policy: RequestPolicy,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(Response, bool), String> {
    let mut redirects = 0;
    loop {
        let vetted = tokio::select! {
            biased;
            _ = cancelled(cancel) => return Err(CANCELLED.into()),
            result = resolve_vetted(&req.url, allow_private, lookup) => result?,
        };
        if policy.loopback_only
            && !vetted.iter().all(|ip| match ip {
                IpAddr::V4(ip) => ip.is_loopback(),
                IpAddr::V6(ip) => {
                    ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|ip| ip.is_loopback())
                }
            })
        {
            return Err("HTTP request must stay on loopback".into());
        }
        let client = tokio::select! {
            biased;
            _ = cancelled(cancel) => return Err(CANCELLED.into()),
            client = state.client(&req.url, vetted.clone(), policy.total_timeout) => client?,
        };
        let mut request = client
            .request(req.method.clone(), req.url.clone())
            .headers(req.headers.clone());
        if let Some(body) = &req.body {
            request = request.body(body.clone());
        }
        let resp = tokio::select! {
            biased;
            _ = cancelled(cancel) => return Err(CANCELLED.into()),
            response = request.send() => response.map_err(|e| e.without_url().to_string())?,
        };
        let status = resp.status();
        match policy.redirect {
            RedirectMode::Manual => return Ok((resp, false)),
            RedirectMode::Error if is_redirect(status) => {
                return Err("HTTP redirect is not allowed".into())
            }
            _ => {}
        }
        let Some(next) = redirect_target(status, resp.headers(), &req.url)? else {
            return Ok((resp, redirects > 0));
        };
        if redirects >= MAX_REDIRECTS {
            return Err("too many redirects".into());
        }
        check_redirect(&req.url, &next)?;
        check_body_replay(&req, status, &next)?;
        allow_private = next_allow_private(allow_private, &vetted);
        apply_redirect(&mut req, status, next);
        redirects += 1;
    }
}

#[tauri::command]
pub async fn lm_ping(state: tauri::State<'_, NetState>, base_url: String) -> Result<u16, String> {
    ping(&state, &base_url).await
}

async fn ping(state: &NetState, base_url: &str) -> Result<u16, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("empty base url".into());
    }
    let parsed =
        Url::parse(&format!("{trimmed}/models")).map_err(|e| format!("invalid url: {e}"))?;
    let _flight = state.register(None)?;
    let addrs = resolve_vetted(&parsed, true, system_lookup).await?;
    let client = tokio::time::timeout(
        Duration::from_secs(5),
        state.client(&parsed, addrs, Some(Duration::from_secs(5))),
    )
    .await
    .map_err(|_| "HTTP client build timed out".to_string())??;
    client
        .get(parsed)
        .send()
        .await
        .map(|resp| resp.status().as_u16())
        .map_err(|e| e.without_url().to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResponseHead {
    status: u16,
    status_text: String,
    headers: Vec<(String, String)>,
    final_url: String,
    redirected: bool,
}

fn header_text(value: &HeaderValue) -> String {
    let mut out = String::with_capacity(value.len());
    for chunk in value.as_bytes().utf8_chunks() {
        out.push_str(chunk.valid());
        for &byte in chunk.invalid() {
            out.push(char::from(byte));
        }
    }
    out
}

fn json_escaped_bound(bytes: &[u8]) -> usize {
    bytes
        .iter()
        .map(|&byte| match byte {
            b'"' | b'\\' => 2,
            0..=0x1f | 0x7f..=0xff => 6,
            _ => 1,
        })
        .sum()
}

fn response_head(
    status: StatusCode,
    headers: &HeaderMap,
    url: &Url,
    redirected: bool,
) -> Result<Vec<u8>, String> {
    const TOO_LARGE: &str = "HTTP response headers exceed 256 KiB";
    if headers.len() > MAX_RESPONSE_HEADERS {
        return Err("too many HTTP response headers".into());
    }
    // Bound worst-case JSON escaping before copying or serializing any header.
    let size: usize = headers
        .iter()
        .map(|(name, value)| {
            json_escaped_bound(name.as_str().as_bytes()) + json_escaped_bound(value.as_bytes()) + 8
        })
        .sum();
    if size + json_escaped_bound(url.as_str().as_bytes()) > MAX_HEAD_BYTES {
        return Err(TOO_LARGE.into());
    }
    let mut final_url = url.clone();
    final_url.set_fragment(None);
    let head = serde_json::to_vec(&ResponseHead {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or_default().into(),
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), header_text(value)))
            .collect(),
        final_url: final_url.into(),
        redirected,
    })
    .map_err(|e| e.to_string())?;
    if head.len() > MAX_HEAD_BYTES {
        return Err(TOO_LARGE.into());
    }
    Ok(head)
}

fn decode_base64(input: &str, cancelled: &AtomicBool) -> Result<Vec<u8>, String> {
    fn digit(byte: u8) -> Result<u8, String> {
        match byte {
            b'A'..=b'Z' => Ok(byte - b'A'),
            b'a'..=b'z' => Ok(byte - b'a' + 26),
            b'0'..=b'9' => Ok(byte - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("invalid base64 request body".into()),
        }
    }

    let (chunks, remainder) = input.as_bytes().as_chunks::<4>();
    if !remainder.is_empty() {
        return Err("invalid base64 length".into());
    }
    let mut output = Vec::with_capacity(input.len() / 4 * 3);
    let count = chunks.len();
    for (index, chunk) in chunks.iter().enumerate() {
        if index % DECODE_CHECK_CHUNKS == 0 && cancelled.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let a = digit(chunk[0])?;
        let b = digit(chunk[1])?;
        output.push((a << 2) | (b >> 4));
        match (chunk[2], chunk[3]) {
            (b'=', b'=') if index + 1 == count && b & 15 == 0 => {}
            (c, b'=') if index + 1 == count => {
                let c = digit(c)?;
                if c & 3 != 0 {
                    return Err("invalid base64 padding".into());
                }
                output.push((b << 4) | (c >> 2));
            }
            (c, d) => {
                let c = digit(c)?;
                output.push((b << 4) | (c >> 2));
                output.push((c << 6) | digit(d)?);
            }
        }
    }
    Ok(output)
}

struct SetOnDrop(Arc<AtomicBool>);

impl Drop for SetOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

// The thread owns the permit, the input and the reservation, so they are all
// held exactly as long as the memory is.
async fn decode_large(
    encoded: String,
    mut reservation: ByteReservation,
) -> Result<(Vec<u8>, ByteReservation), String> {
    let permit = tokio::time::timeout(BASE64_QUEUE_TIMEOUT, BASE64_DECODES.acquire())
        .await
        .map_err(|_| "base64 decode queue timed out".to_string())?
        .map_err(|e| e.to_string())?;
    let abandoned = SetOnDrop(Arc::default());
    let flag = abandoned.0.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let decoded = decode_base64(&encoded, &flag)?;
        drop(encoded);
        reservation.shrink_to(decoded.len());
        Ok((decoded, reservation))
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn request_body(
    body: Option<Vec<u8>>,
    text: Option<String>,
    base64: Option<String>,
    flight: &mut Flight<'_>,
) -> Result<Option<(Vec<u8>, ByteReservation)>, String> {
    const TOO_LARGE: &str = "HTTP request body exceeds 32 MiB";
    let body = match (body, text, base64) {
        (None, None, None) => None,
        (Some(body), None, None) => Some(body),
        (None, Some(text), None) => Some(text.into_bytes()),
        (None, None, Some(encoded)) => {
            if encoded.len() > REQUEST_BODY_CAP.div_ceil(3) * 4 {
                return Err(TOO_LARGE.into());
            }
            let decoded_bytes = encoded.len().div_ceil(4) * 3;
            let mut reservation = flight.state.reserve(encoded.len() + decoded_bytes)?;
            let decoded = if encoded.len() > BLOCKING_DECODE_BYTES {
                tokio::select! {
                    biased;
                    _ = cancelled(&mut flight.receiver) => return Err(CANCELLED.into()),
                    decoded = decode_large(encoded, reservation) => decoded?,
                }
            } else {
                if *flight.receiver.borrow() {
                    return Err(CANCELLED.into());
                }
                let decoded = decode_base64(&encoded, &AtomicBool::new(false))?;
                reservation.shrink_to(decoded.len());
                (decoded, reservation)
            };
            if decoded.0.len() > REQUEST_BODY_CAP {
                return Err(TOO_LARGE.into());
            }
            if *flight.receiver.borrow() {
                return Err(CANCELLED.into());
            }
            return Ok(Some(decoded));
        }
        _ => return Err("provide only one HTTP request body".into()),
    };
    if *flight.receiver.borrow() {
        return Err(CANCELLED.into());
    }
    let Some(body) = body else { return Ok(None) };
    if body.len() > REQUEST_BODY_CAP {
        return Err(TOO_LARGE.into());
    }
    let reservation = flight.state.reserve(body.len())?;
    Ok(Some((body, reservation)))
}

fn outbound_request(
    url: &str,
    method: &str,
    headers: Option<HashMap<String, String>>,
    body: Option<(Vec<u8>, ByteReservation)>,
) -> Result<OutboundRequest, String> {
    let (body, reservation) = body.unzip();
    let mut req = parse_request(url, method, headers, body)?;
    req.reservation = reservation;
    Ok(req)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_http_request(
    state: tauri::State<'_, NetState>,
    url: String,
    method: String,
    headers: Option<HashMap<String, String>>,
    body: Option<Vec<u8>>,
    body_text: Option<String>,
    body_base64: Option<String>,
    allow_private_network: Option<bool>,
    redirect_mode: Option<String>,
    request_id: Option<String>,
) -> Result<IpcResponse, String> {
    let redirect = self::redirect_mode(redirect_mode.as_deref())?;
    let mut flight = state.register(request_id)?;
    let body = request_body(body, body_text, body_base64, &mut flight).await?;
    let req = outbound_request(&url, &method, headers, body)?;
    let allow_private = allow_private_network.unwrap_or(false);
    buffered_request(&mut flight, req, allow_private, redirect)
        .await
        .map(IpcResponse::new)
}

async fn buffered_request(
    flight: &mut Flight<'_>,
    req: OutboundRequest,
    allow_private: bool,
    redirect: RedirectMode,
) -> Result<Vec<u8>, String> {
    tokio::time::timeout(HEADER_TIMEOUT, async {
        let policy = RequestPolicy {
            redirect,
            total_timeout: Some(HEADER_TIMEOUT),
            ..RequestPolicy::default()
        };
        let (response, redirected) = send_vetted(
            req,
            allow_private,
            system_lookup,
            flight.state,
            policy,
            &mut flight.receiver,
        )
        .await?;
        let head = response_head(
            response.status(),
            response.headers(),
            response.url(),
            redirected,
        )?;
        let mut reservation = flight.state.reserve(head.len())?;
        let mut output = (head.len() as u32).to_be_bytes().to_vec();
        output.extend(head);
        let body_start = output.len();
        let mut stream = response.bytes_stream();
        loop {
            let item = tokio::select! {
                biased;
                _ = cancelled(&mut flight.receiver) => return Err(CANCELLED.into()),
                item = stream.next() => item,
            };
            let Some(item) = item else { break };
            let bytes = item.map_err(|e| e.without_url().to_string())?;
            if bytes.len() > BODY_CAP - (output.len() - body_start) {
                return Err("HTTP response exceeds 16 MiB".into());
            }
            reservation.grow(bytes.len())?;
            output.extend_from_slice(&bytes);
        }
        Ok(output)
    })
    .await
    .map_err(|_| "HTTP request timed out".to_string())?
}

fn frame(tag: u8, bytes: &[u8]) -> IpcResponse {
    let mut data = Vec::with_capacity(1 + bytes.len());
    data.push(tag);
    data.extend_from_slice(bytes);
    IpcResponse::new(data)
}

/// Merges chunks that are already waiting, without adding latency. The second
/// value is set once the stream has nothing more to give.
fn coalesce(
    first: Bytes,
    stream: &mut (impl Stream<Item = Result<Bytes, String>> + Unpin),
) -> (Bytes, Option<Result<(), String>>) {
    if first.len() >= COALESCE_BYTES {
        return (first, None);
    }
    let mut merged = Vec::from(first);
    let mut end = None;
    // Stop on empty ready chunks so a stream of empty frames cannot busy-poll.
    for _ in 0..COALESCE_BYTES {
        if merged.len() >= COALESCE_BYTES {
            break;
        }
        match stream.next().now_or_never() {
            Some(Some(Ok(bytes))) if bytes.is_empty() => break,
            Some(Some(Ok(bytes))) => merged.extend_from_slice(&bytes),
            Some(Some(Err(error))) => end = Some(Err(error)),
            Some(None) => end = Some(Ok(())),
            None => break,
        }
        if end.is_some() {
            break;
        }
    }
    (merged.into(), end)
}

/// Returns whether the stream ended normally, as opposed to a cancelled
/// request or a receiver that went away.
async fn forward_body(
    mut stream: impl Stream<Item = Result<Bytes, String>> + Unpin,
    deadline: tokio::time::Instant,
    cancel: &mut watch::Receiver<bool>,
    state: &NetState,
    mut emit: impl FnMut(&[u8]) -> bool,
) -> Result<bool, String> {
    let mut received = 0;
    let mut frames = 0;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(STREAM_EXPIRED.into());
        }
        let timed_out = if remaining < IDLE_TIMEOUT {
            STREAM_EXPIRED
        } else {
            "HTTP stream timed out waiting for data"
        };
        let item = tokio::select! {
            biased;
            _ = cancelled(cancel) => return Ok(false),
            item = tokio::time::timeout(IDLE_TIMEOUT.min(remaining), stream.next()) => {
                item.map_err(|_| timed_out.to_string())?
            }
        };
        let Some(item) = item else { return Ok(true) };
        let (bytes, end) = coalesce(item?, &mut stream);
        if bytes.len() > STREAM_BODY_CAP - received {
            return Err("HTTP stream exceeds 64 MiB".into());
        }
        received += bytes.len();
        frames += 1;
        if frames > MAX_STREAM_FRAMES {
            return Err("HTTP stream exceeds 500000 frames".into());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(STREAM_EXPIRED.into());
        }
        if !bytes.is_empty() {
            let _reservation = state.reserve(bytes.len())?;
            if !emit(&bytes) {
                return Ok(false);
            }
        }
        if let Some(end) = end {
            return end.map(|()| true);
        }
    }
}

async fn run_stream(
    req: OutboundRequest,
    allow_private: bool,
    policy: RequestPolicy,
    deadline: tokio::time::Instant,
    flight: &mut Flight<'_>,
    on_event: &Channel<IpcResponse>,
) -> Result<(), String> {
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let (response, redirected) = await_headers(
        policy.header_timeout.min(remaining),
        send_vetted(
            req,
            allow_private,
            system_lookup,
            flight.state,
            policy,
            &mut flight.receiver,
        ),
    )
    .await?;
    if tokio::time::Instant::now() >= deadline {
        return Err(STREAM_EXPIRED.into());
    }
    let head = response_head(
        response.status(),
        response.headers(),
        response.url(),
        redirected,
    )?;
    if tokio::time::Instant::now() >= deadline {
        return Err(STREAM_EXPIRED.into());
    }
    let _head_reservation = flight.state.reserve(head.len())?;
    if on_event.send(frame(1, &head)).is_err() {
        return Ok(());
    }
    drop(_head_reservation);
    let body = response
        .bytes_stream()
        .map(|item| item.map_err(|e| e.without_url().to_string()));
    let emit = |bytes: &[u8]| on_event.send(frame(2, bytes)).is_ok();
    if forward_body(body, deadline, &mut flight.receiver, flight.state, emit).await? {
        let _ = on_event.send(frame(3, &[]));
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ai_http_stream(
    state: tauri::State<'_, NetState>,
    url: String,
    method: String,
    headers: Option<HashMap<String, String>>,
    body: Option<Vec<u8>>,
    body_text: Option<String>,
    body_base64: Option<String>,
    allow_private_network: Option<bool>,
    loopback_only: Option<bool>,
    header_timeout_ms: Option<u64>,
    redirect_mode: Option<String>,
    request_id: Option<String>,
    on_event: Channel<IpcResponse>,
) -> Result<(), String> {
    // Covers decoding the body as well as the upstream exchange.
    let deadline = tokio::time::Instant::now() + STREAM_TOTAL_TIMEOUT;
    let mut flight = state.register(request_id)?;
    let parsed_redirect = self::redirect_mode(redirect_mode.as_deref());
    let policy = match parsed_redirect {
        Ok(redirect) => RequestPolicy {
            redirect,
            loopback_only: loopback_only.unwrap_or(false),
            header_timeout: header_timeout(header_timeout_ms),
            ..RequestPolicy::default()
        },
        Err(error) => {
            let _ = stream_request(
                Err(error),
                false,
                RequestPolicy::default(),
                deadline,
                &mut flight,
                &on_event,
            )
            .await;
            return Ok(());
        }
    };
    let decoded = request_body(body, body_text, body_base64, &mut flight);
    let req = tokio::time::timeout_at(deadline, decoded)
        .await
        .unwrap_or_else(|_| Err(STREAM_EXPIRED.into()))
        .and_then(|body| outbound_request(&url, &method, headers, body));
    let _ = stream_request(
        req,
        allow_private_network.unwrap_or(false),
        policy,
        deadline,
        &mut flight,
        &on_event,
    )
    .await;
    Ok(())
}

async fn stream_request(
    req: Result<OutboundRequest, String>,
    allow_private: bool,
    policy: RequestPolicy,
    deadline: tokio::time::Instant,
    flight: &mut Flight<'_>,
    on_event: &Channel<IpcResponse>,
) -> Result<(), String> {
    let result = match req {
        Ok(req) => run_stream(req, allow_private, policy, deadline, flight, on_event).await,
        Err(error) => Err(error),
    };
    match result {
        Err(error) if error != CANCELLED => {
            // Nobody listens to a cancelled request any more.
            let cancelled = *flight.receiver.borrow();
            if cancelled {
                return Ok(());
            }
            let _ = on_event.send(frame(4, error.as_bytes()));
            Err(error)
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::net::{Ipv6Addr, TcpListener, TcpStream};
    use std::process::Command;
    use std::sync::mpsc::{self, Receiver};
    use std::thread::{self, JoinHandle};
    use std::time::Instant;
    use tauri::async_runtime::block_on;
    use IpKind::{Blocked, Loopback, Private, Public};

    #[tokio::test(start_paused = true)]
    async fn custom_header_timeout_allows_response_after_sixty_seconds() {
        async fn slow_headers() -> Result<u16, String> {
            tokio::time::sleep(Duration::from_secs(61)).await;
            Ok(200)
        }

        assert!(await_headers(header_timeout(None), slow_headers())
            .await
            .is_err());
        assert_eq!(
            await_headers(header_timeout(Some(180_000)), slow_headers()).await,
            Ok(200)
        );
        assert_eq!(header_timeout(Some(u64::MAX)), Duration::from_secs(300));
    }

    #[test]
    fn ipv4_ranges_and_adjacent_addresses() {
        let ranges = [
            ("0.0.0.0", "0.0.0.0", Loopback, None, Some(Blocked)),
            (
                "0.0.0.1",
                "0.255.255.255",
                Blocked,
                Some(Loopback),
                Some(Public),
            ),
            (
                "127.0.0.0",
                "127.255.255.255",
                Loopback,
                Some(Public),
                Some(Public),
            ),
            (
                "169.254.0.0",
                "169.254.255.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "100.100.100.200",
                "100.100.100.200",
                Blocked,
                Some(Private),
                Some(Private),
            ),
            (
                "168.63.129.16",
                "168.63.129.16",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "10.0.0.0",
                "10.255.255.255",
                Private,
                Some(Public),
                Some(Public),
            ),
            (
                "172.16.0.0",
                "172.31.255.255",
                Private,
                Some(Public),
                Some(Public),
            ),
            (
                "192.168.0.0",
                "192.168.255.255",
                Private,
                Some(Public),
                Some(Public),
            ),
            (
                "100.64.0.0",
                "100.127.255.255",
                Private,
                Some(Public),
                Some(Public),
            ),
            (
                "198.18.0.0",
                "198.19.255.255",
                Private,
                Some(Public),
                Some(Public),
            ),
            (
                "192.0.0.0",
                "192.0.0.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "192.0.2.0",
                "192.0.2.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "198.51.100.0",
                "198.51.100.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "203.0.113.0",
                "203.0.113.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "192.88.99.0",
                "192.88.99.255",
                Blocked,
                Some(Public),
                Some(Public),
            ),
            (
                "224.0.0.0",
                "239.255.255.255",
                Blocked,
                Some(Public),
                Some(Blocked),
            ),
            ("240.0.0.0", "255.255.255.255", Blocked, Some(Blocked), None),
        ];
        for (first, last, kind, before, after) in ranges {
            let first: Ipv4Addr = first.parse().unwrap();
            let last: Ipv4Addr = last.parse().unwrap();
            assert_eq!(ip_kind(first.into()), kind, "{first}");
            assert_eq!(ip_kind(last.into()), kind, "{last}");
            if let Some(kind) = before {
                let ip = Ipv4Addr::from_bits(first.to_bits() - 1);
                assert_eq!(ip_kind(ip.into()), kind, "{ip}");
            }
            if let Some(kind) = after {
                let ip = Ipv4Addr::from_bits(last.to_bits() + 1);
                assert_eq!(ip_kind(ip.into()), kind, "{ip}");
            }
        }
        assert_eq!(ip_kind("192.0.0.192".parse().unwrap()), Blocked);
    }

    #[test]
    fn ipv6_ranges_and_adjacent_addresses() {
        let ranges = [
            ("::", "::1", Loopback, None, Blocked),
            (
                "64:ff9b:1::",
                "64:ff9b:1:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Blocked),
                Blocked,
            ),
            (
                "fd00:ec2::",
                "fd00:ec2:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Private),
                Private,
            ),
            (
                "fd20:ce::254",
                "fd20:ce::254",
                Blocked,
                Some(Private),
                Private,
            ),
            (
                "fd00:c1::a9fe:a9fe",
                "fd00:c1::a9fe:a9fe",
                Blocked,
                Some(Private),
                Private,
            ),
            (
                "fd00:42::42",
                "fd00:42::42",
                Blocked,
                Some(Private),
                Private,
            ),
            (
                "fe80::",
                "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Blocked),
                Private,
            ),
            (
                "fc00::",
                "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                Private,
                Some(Blocked),
                Blocked,
            ),
            (
                "fec0::",
                "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                Private,
                Some(Blocked),
                Blocked,
            ),
            (
                "2001::",
                "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Public),
                Public,
            ),
            (
                "2001:db8::",
                "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Public),
                Public,
            ),
            (
                "3fff::",
                "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Public),
                Public,
            ),
            (
                "2002::",
                "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                Blocked,
                Some(Public),
                Public,
            ),
            (
                "2000::",
                "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
                Public,
                Some(Blocked),
                Blocked,
            ),
        ];
        for (first, last, kind, before, after) in ranges {
            let first: Ipv6Addr = first.parse().unwrap();
            let last: Ipv6Addr = last.parse().unwrap();
            assert_eq!(ip_kind(first.into()), kind, "{first}");
            assert_eq!(ip_kind(last.into()), kind, "{last}");
            if let Some(kind) = before {
                let ip = Ipv6Addr::from_bits(first.to_bits() - 1);
                assert_eq!(ip_kind(ip.into()), kind, "{ip}");
            }
            let ip = Ipv6Addr::from_bits(last.to_bits() + 1);
            assert_eq!(ip_kind(ip.into()), after, "{ip}");
        }
        for literal in [
            "::8.8.8.8",
            "::ffff:0:8.8.8.8",
            "100::1",
            "5f00::1",
            "ff02::1",
        ] {
            assert_eq!(ip_kind(literal.parse().unwrap()), Blocked, "{literal}");
        }
    }

    #[test]
    fn ipv6_embedded_ipv4_addresses() {
        for (literal, kind) in [
            ("0.0.0.0", Loopback),
            ("127.0.0.1", Loopback),
            ("10.0.0.1", Private),
            ("100.64.0.1", Private),
            ("169.254.169.254", Blocked),
            ("100.100.100.200", Blocked),
            ("168.63.129.16", Blocked),
            ("192.0.0.192", Blocked),
            ("8.8.8.8", Public),
            ("255.255.255.255", Blocked),
        ] {
            for prefix in ["::ffff:", "64:ff9b::"] {
                let ip = format!("{prefix}{literal}").parse().unwrap();
                assert_eq!(ip_kind(ip), kind, "{ip}");
            }
            let ip = format!("64:ff9b:1::{literal}").parse().unwrap();
            assert_eq!(ip_kind(ip), Blocked, "{ip}");
        }
        for literal in [
            "::fffe:ffff:ffff",
            "::1:0:0:0",
            "64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff",
            "64:ff9b::1:0:0",
        ] {
            assert_eq!(ip_kind(literal.parse().unwrap()), Blocked, "{literal}");
        }
    }

    #[test]
    fn url_literals_are_extracted_as_ips() {
        for (host, canonical) in [
            ("[fd00:ec2::254]", "fd00:ec2::254"),
            ("[::ffff:169.254.169.254]", "::ffff:169.254.169.254"),
            ("[::1]", "::1"),
            ("127.1", "127.0.0.1"),
            ("0x7f000001", "127.0.0.1"),
            ("2130706433", "127.0.0.1"),
            ("169.254.169.254.", "169.254.169.254"),
        ] {
            let url = Url::parse(&format!("http://{host}/")).unwrap();
            assert_eq!(
                validate_url(&url),
                Ok(Target::Ip(canonical.parse().unwrap()))
            );
        }
        let url = Url::parse("http://EXAMPLE.com./").unwrap();
        assert_eq!(validate_url(&url), Ok(Target::Name("example.com.".into())));
    }

    #[test]
    fn url_validation_refuses_metadata_names_schemes_and_userinfo() {
        for name in [
            "MeTaDaTa",
            "MeTaDaTa.Google.Internal",
            "MeTaDaTa.Goog",
            "MeTaDaTa.Azure.Com",
            "Instance-Data",
            "Instance-Data.EC2.Internal",
        ] {
            for suffix in ["", ".", "..."] {
                let url = Url::parse(&format!("http://{name}{suffix}/")).unwrap();
                assert!(validate_url(&url).is_err(), "{url}");
            }
        }
        assert!(is_blocked_host_name(""));
        assert!(validate_url(&Url::parse("http://.../").unwrap()).is_err());
        for literal in [
            "http://user@example.com/",
            "http://:password@example.com/",
            "ftp://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(
                validate_url(&Url::parse(literal).unwrap()).is_err(),
                "{literal}"
            );
        }
    }

    #[test]
    fn vetting_rejects_any_disallowed_address() {
        let public = "8.8.8.8".parse().unwrap();
        let private = "192.168.1.1".parse().unwrap();
        let loopback = "127.0.0.1".parse().unwrap();
        let blocked = "169.254.169.254".parse().unwrap();
        for opted_in in [false, true] {
            assert!(vet_addresses(vec![], "test", opted_in).is_err());
            assert_eq!(
                vet_addresses(vec![public, private, blocked], "test", opted_in),
                Err("host not allowed: test".into())
            );
            assert_eq!(
                vet_addresses(vec![public], "test", opted_in),
                Ok(vec![public])
            );
        }
        for ip in [private, loopback] {
            assert!(vet_addresses(vec![public, ip], "test", false).is_err());
            assert_eq!(
                vet_addresses(vec![public, ip], "test", true),
                Ok(vec![public, ip])
            );
        }
    }

    const PAYLOAD_HEADERS: [&str; 4] = [
        "content-type",
        "content-encoding",
        "content-language",
        "content-location",
    ];
    const CROSS_ORIGIN_HEADERS: [&str; 5] = [
        "accept",
        "accept-language",
        "content-type",
        "content-encoding",
        "user-agent",
    ];
    const SENSITIVE_HEADERS: [&str; 8] = [
        "authorization",
        "cookie",
        "proxy-authorization",
        "x-api-key",
        "api-key",
        "x-goog-api-key",
        "x-custom-token",
        "referer",
    ];

    #[test]
    fn redirect_method_and_payload_transitions() {
        for status in [301, 302, 303, 307, 308] {
            for method in ["POST", "PUT", "GET", "HEAD"] {
                let headers = PAYLOAD_HEADERS
                    .map(|name| (name.into(), "value".into()))
                    .into();
                let mut req = parse_request(
                    "https://a.test/old",
                    method,
                    Some(headers),
                    Some(b"payload".to_vec()),
                )
                .unwrap();
                let next = req.url.join("/new").unwrap();
                apply_redirect(
                    &mut req,
                    StatusCode::from_u16(status).unwrap(),
                    next.clone(),
                );
                let drop_payload =
                    status == 303 || (matches!(status, 301 | 302) && method == "POST");
                let expected = if drop_payload && method != "HEAD" {
                    "GET"
                } else {
                    method
                };
                assert_eq!(req.method, expected, "{status} {method}");
                assert_eq!(
                    req.body.as_deref(),
                    (!drop_payload).then_some(b"payload".as_slice())
                );
                for name in PAYLOAD_HEADERS {
                    assert_eq!(
                        req.headers.contains_key(name),
                        !drop_payload,
                        "{status} {method} {name}"
                    );
                }
                assert_eq!(req.url, next);
            }
        }
    }

    #[test]
    fn cross_origin_redirects_keep_only_allowlisted_headers() {
        for (destination, same_origin) in [
            ("http://a.test:80/other", true),
            ("https://a.test/other", false),
            ("http://b.test/other", false),
            ("http://a.test:8080/other", false),
        ] {
            let mut req = parse_request("http://a.test/start", "GET", None, None).unwrap();
            for name in CROSS_ORIGIN_HEADERS.into_iter().chain(SENSITIVE_HEADERS) {
                req.headers.append(name, HeaderValue::from_static("first"));
                req.headers.append(name, HeaderValue::from_static("second"));
            }
            apply_redirect(
                &mut req,
                StatusCode::TEMPORARY_REDIRECT,
                Url::parse(destination).unwrap(),
            );
            for name in CROSS_ORIGIN_HEADERS {
                assert_eq!(
                    req.headers.get_all(name).iter().count(),
                    2,
                    "{destination} {name}"
                );
            }
            for name in SENSITIVE_HEADERS {
                assert_eq!(
                    req.headers.get_all(name).iter().count(),
                    if same_origin { 2 } else { 0 },
                    "{destination} {name}"
                );
            }
        }
    }

    #[test]
    fn redirect_security_and_location_handling() {
        let current = Url::parse("https://a.test/base/start?token=old").unwrap();
        let mut headers = HeaderMap::new();
        assert_eq!(
            redirect_target(StatusCode::FOUND, &headers, &current),
            Ok(None)
        );
        for (location, expected) in [
            ("", current.as_str()),
            ("../next", "https://a.test/next"),
            ("https://b.test/next", "https://b.test/next"),
            ("//b.test/next", "https://b.test/next"),
            ("/caf\u{e9}", "https://a.test/caf%C3%A9"),
        ] {
            headers.insert(
                "location",
                HeaderValue::from_bytes(location.as_bytes()).unwrap(),
            );
            for code in [301, 302, 303, 307, 308] {
                let next = redirect_target(StatusCode::from_u16(code).unwrap(), &headers, &current)
                    .unwrap()
                    .unwrap();
                assert_eq!(next.as_str(), expected);
                assert_eq!(check_redirect(&current, &next), Ok(()));
            }
        }
        headers.insert(
            "location",
            HeaderValue::from_static("https://metadata.google.internal/first"),
        );
        headers.append(
            "location",
            HeaderValue::from_static("https://b.test/second"),
        );
        let next = redirect_target(StatusCode::FOUND, &headers, &current)
            .unwrap()
            .unwrap();
        assert_eq!(next.as_str(), "https://metadata.google.internal/first");
        assert_eq!(
            check_redirect(&current, &next),
            Err("host not allowed: metadata.google.internal".into())
        );
        for location in [b"https://[broken?token=secret".as_slice(), b"/\xff"] {
            headers.insert("location", HeaderValue::from_bytes(location).unwrap());
            assert_eq!(
                redirect_target(StatusCode::FOUND, &headers, &current),
                Err("invalid redirect location".into())
            );
        }
        for code in [200, 300, 304, 305, 306, 399] {
            assert_eq!(
                redirect_target(StatusCode::from_u16(code).unwrap(), &headers, &current),
                Ok(None)
            );
        }
        for location in [
            "https://user:secret@b.test/?token=secret",
            "ftp://b.test/?token=secret",
            "http://b.test/?token=secret",
            "http://127.0.0.1/?token=secret",
        ] {
            headers.insert("location", HeaderValue::from_static(location));
            let next = redirect_target(StatusCode::FOUND, &headers, &current)
                .unwrap()
                .unwrap();
            assert!(!check_redirect(&current, &next)
                .unwrap_err()
                .contains("secret"));
        }
        let http = Url::parse("http://a.test/").unwrap();
        assert_eq!(check_redirect(&http, &current), Ok(()));
    }

    #[test]
    fn private_opt_in_is_lost_after_any_public_address() {
        let private = "10.0.0.1".parse().unwrap();
        let loopback = "::1".parse().unwrap();
        let public = "8.8.8.8".parse().unwrap();
        assert!(next_allow_private(true, &[private, loopback]));
        assert!(!next_allow_private(true, &[public]));
        assert!(!next_allow_private(true, &[private, public]));
        assert!(!next_allow_private(false, &[private, loopback]));
    }

    #[test]
    fn pinned_resolver_preserves_address_order_and_uses_port_zero() {
        let ips: Vec<IpAddr> = ["127.0.0.1", "::1", "192.0.2.1", "2001:db8::1"]
            .map(|ip| ip.parse().unwrap())
            .into();
        let resolver = PinnedResolver(ips.clone());
        let resolved: Vec<_> =
            block_on(Resolve::resolve(&resolver, "unused.test".parse().unwrap()))
                .unwrap()
                .collect();
        let expected: Vec<_> = ips.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect();
        assert_eq!(resolved, expected);
    }

    #[test]
    fn sanitize_headers_refuses_control_bytes_and_forbidden_headers() {
        for value in ["bar\r\nX-Evil: yes", "foo\0bar"] {
            assert!(sanitize_headers(Some([("x-foo".into(), value.into())].into())).is_err());
        }
        for name in HEADER_BLOCKLIST {
            assert!(
                sanitize_headers(Some([(name.to_ascii_uppercase(), "value".into())].into()))
                    .is_err(),
                "{name}"
            );
        }
    }

    const IO_TIMEOUT: Duration = Duration::from_secs(10);

    struct WireRequest {
        line: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    struct Server {
        worker: JoinHandle<()>,
        requests: Receiver<WireRequest>,
    }

    impl Server {
        fn finish(self) -> Vec<WireRequest> {
            self.worker.join().unwrap();
            self.requests.into_iter().collect()
        }
    }

    fn listener() -> TcpListener {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        listener
    }

    fn url(listener: &TcpListener, host: &str, path: &str) -> String {
        format!(
            "http://{host}:{}{path}",
            listener.local_addr().unwrap().port()
        )
    }

    fn assert_untouched(listener: &TcpListener) {
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
    }

    fn read_request(socket: &mut TcpStream) -> WireRequest {
        let mut reader = BufReader::new(socket);
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        let mut headers = HashMap::new();
        loop {
            let mut header = String::new();
            assert_ne!(reader.read_line(&mut header).unwrap(), 0);
            if header == "\r\n" {
                break;
            }
            let (name, value) = header.split_once(':').unwrap();
            headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
        }
        let len = headers
            .get("content-length")
            .map_or(0, |len| len.parse().unwrap());
        let mut body = vec![0; len];
        reader.read_exact(&mut body).unwrap();
        WireRequest {
            line: line.trim_end().into(),
            headers,
            body,
        }
    }

    fn serve(listener: TcpListener, responses: Vec<String>) -> Server {
        let (sender, requests) = mpsc::channel();
        let worker = thread::spawn(move || {
            for response in responses {
                let deadline = Instant::now() + IO_TIMEOUT;
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "timed out waiting for request");
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(e) => panic!("accept failed: {e}"),
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket.set_read_timeout(Some(IO_TIMEOUT)).unwrap();
                socket.set_write_timeout(Some(IO_TIMEOUT)).unwrap();
                sender.send(read_request(&mut socket)).unwrap();
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        Server { worker, requests }
    }

    fn reply(status: &str, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        )
    }

    fn redirect(status: &str, destination: &str) -> String {
        reply(status, &format!("Location: {destination}\r\n"), "")
    }

    #[derive(Debug, serde::Deserialize)]
    struct TestHead {
        status: u16,
        headers: Vec<(String, String)>,
    }

    #[derive(Debug)]
    struct Buffered {
        status: u16,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    async fn request_test(
        url: String,
        method: String,
        headers: Option<HashMap<String, String>>,
        body: Option<Vec<u8>>,
        allow_private: Option<bool>,
    ) -> Result<Buffered, String> {
        let req = parse_request(&url, &method, headers, body)?;
        let state = NetState::default();
        let mut flight = state.register(None)?;
        let bytes = buffered_request(
            &mut flight,
            req,
            allow_private.unwrap_or(false),
            RedirectMode::Follow,
        )
        .await?;
        let len = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
        let head: TestHead = serde_json::from_slice(&bytes[4..4 + len]).unwrap();
        Ok(Buffered {
            status: head.status,
            headers: head.headers.into_iter().collect(),
            body: bytes[4 + len..].to_vec(),
        })
    }

    async fn stream_test(
        url: String,
        method: String,
        headers: Option<HashMap<String, String>>,
        body: Option<Vec<u8>>,
        allow_private: Option<bool>,
        channel: Channel<IpcResponse>,
    ) -> Result<(), String> {
        let req = parse_request(&url, &method, headers, body);
        let state = NetState::default();
        let mut flight = state.register(None)?;
        stream_request(
            req,
            allow_private.unwrap_or(false),
            RequestPolicy::default(),
            tokio::time::Instant::now() + STREAM_TOTAL_TIMEOUT,
            &mut flight,
            &channel,
        )
        .await
    }

    #[derive(Debug)]
    enum AiStreamEvent {
        Headers {
            status: u16,
            headers: HashMap<String, String>,
        },
        Chunk {
            bytes: Vec<u8>,
        },
        End,
        Error {
            message: String,
        },
    }

    fn decode_frame(payload: tauri::ipc::InvokeResponseBody) -> AiStreamEvent {
        let tauri::ipc::InvokeResponseBody::Raw(data) = payload else {
            panic!("expected binary frame");
        };
        match data[0] {
            1 => {
                let head: TestHead = serde_json::from_slice(&data[1..]).unwrap();
                AiStreamEvent::Headers {
                    status: head.status,
                    headers: head.headers.into_iter().collect(),
                }
            }
            2 => AiStreamEvent::Chunk {
                bytes: data[1..].to_vec(),
            },
            3 => AiStreamEvent::End,
            4 => AiStreamEvent::Error {
                message: String::from_utf8(data[1..].to_vec()).unwrap(),
            },
            tag => panic!("unexpected frame tag {tag}"),
        }
    }

    fn event_channel() -> (Channel<IpcResponse>, Receiver<AiStreamEvent>) {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |payload| {
            tx.send(decode_frame(payload))
                .map_err(|e| tauri::Error::Io(io::Error::new(io::ErrorKind::BrokenPipe, e)))
        });
        (channel, rx)
    }

    #[test]
    fn decodes_binary_and_rejects_bad_base64() {
        assert_eq!(
            decode_base64("AP+A", &AtomicBool::new(false)).unwrap(),
            [0, 255, 128]
        );
        assert_eq!(decode_base64("AA==", &AtomicBool::new(false)).unwrap(), [0]);
        assert_eq!(
            decode_base64("AAE=", &AtomicBool::new(false)).unwrap(),
            [0, 1]
        );
        for invalid in ["AAAA=", "AA==AAAA", "AB==", "AAF=", "A!=!"] {
            assert!(decode_base64(invalid, &AtomicBool::new(false)).is_err());
        }
    }

    #[test]
    fn cancellation_registration_is_cleaned_up() {
        let state = NetState::default();
        let mut flight = state.register(Some("id".into())).unwrap();
        assert!(state.register(Some("id".into())).is_err());
        state.in_flight.lock().unwrap().active["id"]
            .send(true)
            .unwrap();
        block_on(cancelled(&mut flight.receiver));
        drop(flight);
        assert!(state.in_flight.lock().unwrap().active.is_empty());
    }

    #[test]
    fn concurrent_requests_are_bounded_with_and_without_ids() {
        let state = NetState::default();
        let mut flights: Vec<_> = (0..MAX_IN_FLIGHT)
            .map(|i| state.register((i % 2 == 0).then(|| i.to_string())).unwrap())
            .collect();
        for id in [None, Some("extra".into())] {
            assert!(state.register(id).err().unwrap().contains("too many"));
        }
        flights.pop();
        flights.push(state.register(Some("extra".into())).unwrap());
        assert!(state.register(None).is_err());
        // A refused duplicate must not consume a slot.
        flights.pop();
        assert!(state.register(Some("0".into())).is_err());
        drop(state.register(None).unwrap());
        drop(flights);
        assert_eq!(state.in_flight.lock().unwrap().active_count, 0);
    }

    #[test]
    fn cancellation_and_cleanup_survive_poisoned_locks() {
        let state = NetState::default();
        thread::scope(|scope| {
            let _ = scope
                .spawn(|| {
                    let _flights = state.in_flight.lock().unwrap();
                    let _clients = state.clients.lock().unwrap();
                    panic!("poison");
                })
                .join();
        });
        assert!(state.in_flight.is_poisoned() && state.clients.is_poisoned());
        let mut flight = state.register(Some("id".into())).unwrap();
        state.cancel("id".into());
        block_on(cancelled(&mut flight.receiver));
        drop(flight);
        assert!(state.register(Some("id".into())).is_ok());
        let target = Url::parse("https://example.test").unwrap();
        let client = state.client(&target, vec!["1.1.1.1".parse().unwrap()], None);
        assert!(block_on(client).is_ok());
    }

    #[test]
    fn request_bodies_are_capped_before_decoding() {
        let state = NetState::default();
        let mut flight = state.register(Some("id".into())).unwrap();
        let mut decode = |body, text, base64| {
            block_on(request_body(body, text, base64, &mut flight))
                .map(|body| body.map(|(bytes, _)| bytes))
        };
        let over = REQUEST_BODY_CAP + 1;
        // Invalid base64 proves the size check runs before any decoding.
        let encoded = "!".repeat(REQUEST_BODY_CAP.div_ceil(3) * 4 + 4);
        for result in [
            decode(Some(vec![0; over]), None, None),
            decode(None, Some("a".repeat(over)), None),
            decode(None, None, Some(encoded)),
        ] {
            assert_eq!(result.unwrap_err(), "HTTP request body exceeds 32 MiB");
        }
        let large = "AAAA".repeat(BLOCKING_DECODE_BYTES / 4 + 1);
        assert_eq!(
            decode(None, None, Some(large.clone())).unwrap().unwrap(),
            vec![0; large.len() / 4 * 3]
        );
        assert!(decode(Some(vec![]), Some(String::new()), None).is_err());
        assert_eq!(decode(None, None, None), Ok(None));

        state.cancel("id".into());
        for base64 in [large, "AAAA".into()] {
            assert_eq!(decode(None, None, Some(base64)).unwrap_err(), CANCELLED);
        }
    }

    #[test]
    fn buffered_bytes_share_one_budget() {
        let state = NetState::default();
        let used = || state.buffered_bytes.load(Ordering::Relaxed);
        let mut flight = state.register(None).unwrap();
        let mut decode =
            |body, base64| block_on(request_body(body, None, base64, &mut flight)).unwrap();

        // Only the decoded size stays reserved once decoding is done.
        let small = decode(None, Some("AAA=".into()));
        assert_eq!(used(), 2);
        let large = decode(None, Some("AAAA".repeat(BLOCKING_DECODE_BYTES)));
        assert_eq!(used(), 2 + BLOCKING_DECODE_BYTES * 3);
        drop((small, large));
        assert_eq!(used(), 0);

        let mut held = state.reserve(MAX_IN_FLIGHT_BYTES - 4).unwrap();
        assert!(held.grow(5).is_err());
        assert_eq!(used(), MAX_IN_FLIGHT_BYTES - 4);
        let req = outbound_request(
            "https://a.test/",
            "POST",
            None,
            decode(Some(vec![0; 4]), None),
        );
        let mut req = req.unwrap();
        assert_eq!(
            block_on(request_body(Some(vec![0]), None, None, &mut flight)).unwrap_err(),
            "HTTP proxy memory budget exceeded"
        );
        // Dropping the body on a redirect gives its share back.
        let next = Url::parse("https://a.test/next").unwrap();
        apply_redirect(&mut req, StatusCode::SEE_OTHER, next);
        assert_eq!(used(), MAX_IN_FLIGHT_BYTES - 4);
        drop(held);
        assert_eq!(used(), 0);
    }

    #[test]
    fn abandoned_decodes_stop_early() {
        let flag = Arc::<AtomicBool>::default();
        drop(SetOnDrop(flag.clone()));
        assert_eq!(decode_base64("AAAA", &flag).unwrap_err(), CANCELLED);
    }

    #[test]
    fn request_ids_and_headers_are_bounded() {
        let state = NetState::default();
        for id in [String::new(), "a".repeat(MAX_ID_BYTES + 1)] {
            assert_eq!(
                state.register(Some(id)).err().unwrap(),
                "invalid request ID"
            );
        }
        let longest = "a".repeat(MAX_ID_BYTES);
        state.cancel(longest.clone());
        assert!(*state.register(Some(longest)).unwrap().receiver.borrow());

        let headers = |count: usize, size: usize| {
            sanitize_headers(Some(
                (0..count)
                    .map(|i| (format!("x-{i:03}"), "a".repeat(size)))
                    .collect(),
            ))
        };
        assert!(headers(MAX_REQUEST_HEADERS, 1).is_ok());
        assert!(headers(MAX_REQUEST_HEADERS + 1, 1).is_err());
        assert!(headers(1, MAX_REQUEST_HEADER_BYTES - 5).is_ok());
        assert!(headers(1, MAX_REQUEST_HEADER_BYTES - 4).is_err());
    }

    #[test]
    fn redirect_modes_follow_return_or_refuse() {
        assert_eq!(redirect_mode(None), Ok(RedirectMode::Follow));
        assert!(redirect_mode(Some("Follow")).is_err());

        let run = |mode: &str, responses: Vec<String>, local: TcpListener| {
            let state = NetState::default();
            let mut flight = state.register(None).unwrap();
            let target = format!("{}#part", url(&local, "127.0.0.1", "/"));
            let server = serve(local, responses);
            let req = parse_request(&target, "GET", None, None).unwrap();
            let mode = redirect_mode(Some(mode)).unwrap();
            let result = block_on(buffered_request(&mut flight, req, true, mode));
            server.finish();
            result.map(|bytes| {
                let len = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
                serde_json::from_slice::<serde_json::Value>(&bytes[4..4 + len]).unwrap()
            })
        };
        let moved = || redirect("302 Found", "/next");
        let ok = || reply("200 OK", "", "x");

        let local = listener();
        let base = url(&local, "127.0.0.1", "");
        let head = run("follow", vec![moved(), ok()], local).unwrap();
        assert_eq!(head["finalUrl"], format!("{base}/next"));
        assert_eq!(head["redirected"], true);
        assert_eq!(head["statusText"], "OK");

        let local = listener();
        let base = url(&local, "127.0.0.1", "");
        let head = run("manual", vec![moved()], local).unwrap();
        assert_eq!(head["status"], 302);
        assert_eq!(head["finalUrl"], format!("{base}/"));
        assert_eq!(head["redirected"], false);

        let error = run("error", vec![moved()], listener()).unwrap_err();
        assert!(error.contains("redirect"), "{error}");
        assert_eq!(run("error", vec![ok()], listener()).unwrap()["status"], 200);
    }

    #[test]
    fn pings_share_the_flight_limit_and_the_client_cache() {
        let state = NetState::default();
        let local = listener();
        let base = url(&local, "127.0.0.1", "/v1/");
        let server = serve(local, vec![reply("200 OK", "", "x")]);
        assert_eq!(block_on(ping(&state, &base)), Ok(200));
        assert_eq!(server.finish()[0].line, "GET /v1/models HTTP/1.1");
        assert_eq!(state.clients.lock().unwrap().len(), 1);

        let _flights: Vec<_> = (0..MAX_IN_FLIGHT)
            .map(|_| state.register(None).unwrap())
            .collect();
        assert!(block_on(ping(&state, &base))
            .unwrap_err()
            .contains("too many"));
    }

    #[test]
    fn only_standard_methods_are_accepted() {
        for method in ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] {
            assert_eq!(parse_method(method).unwrap().as_str(), method);
        }
        for method in ["CONNECT", "TRACE", "get", "PURGE", ""] {
            assert!(parse_method(method).is_err(), "{method}");
        }
    }

    #[test]
    fn response_heads_are_capped_and_decoded() {
        let url = Url::parse("https://a.test/").unwrap();
        let head = |headers: &HeaderMap| response_head(StatusCode::OK, headers, &url, false);
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-utf8",
            HeaderValue::from_bytes("caf\u{e9}".as_bytes()).unwrap(),
        );
        headers.insert("x-latin1", HeaderValue::from_bytes(b"caf\xe9").unwrap());
        let parsed: TestHead = serde_json::from_slice(&head(&headers).unwrap()).unwrap();
        assert!(parsed.headers.iter().all(|(_, value)| value == "caf\u{e9}"));

        let value = HeaderValue::from_str(&"a".repeat(MAX_HEAD_BYTES)).unwrap();
        headers.insert("x-large", value);
        assert!(head(&headers).is_err());

        let mut headers = HeaderMap::new();
        for _ in 0..MAX_RESPONSE_HEADERS {
            headers.append("x-many", HeaderValue::from_static("a"));
        }
        assert!(head(&headers).is_ok());
        headers.append("x-many", HeaderValue::from_static("a"));
        assert!(head(&headers).unwrap_err().contains("too many"));
    }

    #[test]
    fn cross_origin_redirects_never_replay_a_body() {
        for (status, method, refused) in [
            (307, "POST", true),
            (308, "POST", true),
            (301, "PUT", true),
            (302, "PATCH", true),
            (301, "POST", false),
            (302, "POST", false),
            (303, "PUT", false),
        ] {
            let status = StatusCode::from_u16(status).unwrap();
            let next = Url::parse("https://b.test/").unwrap();
            let same = Url::parse("https://a.test/next").unwrap();
            let body = Some(b"payload".to_vec());
            let req = parse_request("https://a.test/", method, None, body).unwrap();
            assert_eq!(
                check_body_replay(&req, status, &next).is_err(),
                refused,
                "{status} {method}"
            );
            assert!(check_body_replay(&req, status, &same).is_ok());
            let req = parse_request("https://a.test/", method, None, None).unwrap();
            assert!(check_body_replay(&req, status, &next).is_ok());
        }

        let local = listener();
        let untouched = listener();
        let first = url(&local, "127.0.0.1", "/");
        let next = url(&untouched, "127.0.0.1", "/");
        let server = serve(local, vec![redirect("307 Temporary Redirect", &next)]);
        let error = block_on(request_test(
            first,
            "POST".into(),
            None,
            Some(b"payload".to_vec()),
            Some(true),
        ))
        .unwrap_err();
        assert!(error.contains("cross-origin redirect"), "{error}");
        assert_eq!(server.finish().len(), 1);
        assert_untouched(&untouched);
    }

    fn wait_for(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + IO_TIMEOUT;
        while !condition() {
            assert!(Instant::now() < deadline, "condition was never met");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn hung_dns_lookups_release_their_permit_and_count_as_orphans() {
        static LIMITS: DnsLimits = DnsLimits::new(1);
        static HANG: AtomicBool = AtomicBool::new(true);
        fn hung_lookup(_: &str) -> io::Result<Vec<IpAddr>> {
            wait_for(|| !HANG.load(Ordering::Relaxed));
            Ok(vec![])
        }
        let lookup = |limit| {
            block_on(bounded_lookup(
                "a.test".into(),
                hung_lookup,
                &LIMITS,
                Duration::from_millis(limit),
            ))
        };
        let orphans = || LIMITS.orphans.load(Ordering::Relaxed);
        for expected in 1..=2 {
            assert_eq!(lookup(50).unwrap_err(), "dns: lookup timed out");
            assert_eq!(LIMITS.permits.available_permits(), 1);
            assert_eq!(orphans(), expected);
        }

        LIMITS
            .orphans
            .fetch_add(DNS_ORPHAN_CAP - 2, Ordering::Relaxed);
        assert_eq!(lookup(50).unwrap_err(), "dns: too many stalled lookups");
        LIMITS
            .orphans
            .fetch_sub(DNS_ORPHAN_CAP - 2, Ordering::Relaxed);

        HANG.store(false, Ordering::Relaxed);
        wait_for(|| orphans() == 0);
        assert_eq!(lookup(10_000), Ok(vec![]));
        assert_eq!(orphans(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn waiting_for_a_dns_slot_has_its_own_timeout() {
        static LIMITS: DnsLimits = DnsLimits::new(0);
        let start = tokio::time::Instant::now();
        let result = bounded_lookup("a.test".into(), system_lookup, &LIMITS, DNS_TIMEOUT).await;
        assert_eq!(result.unwrap_err(), "dns: too many lookups in progress");
        assert_eq!(start.elapsed(), DNS_QUEUE_TIMEOUT);
    }

    fn drip(interval: Duration, size: usize) -> impl Stream<Item = Result<Bytes, String>> + Unpin {
        let chunk = Bytes::from(vec![0; size]);
        Box::pin(futures_util::stream::unfold(
            chunk,
            move |chunk| async move {
                tokio::time::sleep(interval).await;
                Some((Ok(chunk.clone()), chunk))
            },
        ))
    }

    #[tokio::test(start_paused = true)]
    async fn streams_have_an_overall_deadline_an_idle_limit_and_a_byte_cap() {
        let (sender, mut cancel) = watch::channel(false);
        let start = tokio::time::Instant::now();
        let deadline = start + STREAM_TOTAL_TIMEOUT;
        let second = Duration::from_secs(1);

        let state = NetState::default();
        let dripped = forward_body(drip(60 * second, 1), deadline, &mut cancel, &state, |_| {
            true
        })
        .await;
        assert_eq!(dripped.unwrap_err(), "HTTP stream exceeded 15 minutes");
        assert_eq!(start.elapsed(), STREAM_TOTAL_TIMEOUT);

        let start = tokio::time::Instant::now();
        let deadline = start + STREAM_TOTAL_TIMEOUT;
        let idle = forward_body(drip(121 * second, 1), deadline, &mut cancel, &state, |_| {
            true
        })
        .await;
        assert_eq!(idle.unwrap_err(), "HTTP stream timed out waiting for data");
        assert_eq!(start.elapsed(), IDLE_TIMEOUT);

        let mut received = 0;
        let count = |bytes: &[u8]| {
            received += bytes.len();
            true
        };
        let chunk = 5 * 1024 * 1024;
        let capped = forward_body(
            drip(Duration::ZERO, chunk),
            deadline,
            &mut cancel,
            &state,
            count,
        )
        .await;
        assert_eq!(capped.unwrap_err(), "HTTP stream exceeds 64 MiB");
        assert_eq!(received, STREAM_BODY_CAP / chunk * chunk);

        sender.send(true).unwrap();
        let stopped = forward_body(drip(second, 1), deadline, &mut cancel, &state, |_| true).await;
        assert_eq!(stopped, Ok(false));
    }

    #[tokio::test(start_paused = true)]
    async fn small_chunks_are_merged_and_frames_are_capped() {
        type Item = Result<Bytes, String>;
        let (_sender, mut cancel) = watch::channel(false);
        let state = NetState::default();
        let deadline = tokio::time::Instant::now() + STREAM_TOTAL_TIMEOUT;
        let byte = || Ok(Bytes::from_static(b"a"));

        for (last, expected) in [
            (None, Ok(true)),
            (Some(Err("broken".to_string())), Err("broken".to_string())),
        ] {
            let items = std::iter::repeat_with(byte).take(COALESCE_BYTES + 5);
            let ready = futures_util::stream::iter(items.chain(last).collect::<Vec<Item>>());
            let mut sizes = Vec::new();
            let result = forward_body(ready, deadline, &mut cancel, &state, |bytes| {
                sizes.push(bytes.len());
                true
            })
            .await;
            assert_eq!(result, expected);
            assert_eq!(sizes, [COALESCE_BYTES, 5]);
        }

        // A chunk that is not ready yet must not hold back the previous one.
        let flood = Box::pin(futures_util::stream::unfold((), |()| async {
            tokio::task::yield_now().await;
            Some((Ok(Bytes::from_static(b"a")), ()))
        }));
        let mut frames = 0;
        let result = forward_body(flood, deadline, &mut cancel, &state, |bytes| {
            assert_eq!(bytes.len(), 1);
            frames += 1;
            true
        })
        .await;
        assert_eq!(result.unwrap_err(), "HTTP stream exceeds 500000 frames");
        assert_eq!(frames, MAX_STREAM_FRAMES);

        let mut empty = futures_util::stream::iter(vec![
            Ok(Bytes::new()),
            Ok(Bytes::new()),
            Ok(Bytes::from_static(b"ok")),
        ]);
        let (merged, end) = coalesce(Bytes::new(), &mut empty);
        assert!(merged.is_empty());
        assert!(end.is_none());
    }

    fn fake_lookup(name: &str) -> io::Result<Vec<IpAddr>> {
        let ip = match name {
            "a.test" | "b.test" => "127.0.0.1",
            "meta.test" => "169.254.169.254",
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "unknown test hostname",
                ))
            }
        };
        Ok(vec![ip.parse().unwrap()])
    }

    #[test]
    fn buffered_and_streamed_commands_succeed() {
        let local = listener();
        let url = url(&local, "127.0.0.1", "/");
        let response = reply("201 Created", "X-Test: sent\r\n", "x");
        let server = serve(local, vec![response.clone(), response]);

        let buffered = block_on(request_test(
            url.clone(),
            "GET".into(),
            None,
            None,
            Some(true),
        ))
        .unwrap();
        assert_eq!(buffered.status, 201);
        assert_eq!(buffered.headers["x-test"], "sent");
        assert_eq!(buffered.body, b"x");

        let (channel, events) = event_channel();
        block_on(stream_test(
            url,
            "GET".into(),
            None,
            None,
            Some(true),
            channel,
        ))
        .unwrap();
        let events: Vec<_> = events.try_iter().collect();
        match events.as_slice() {
            [AiStreamEvent::Headers { status, headers }, AiStreamEvent::Chunk { bytes }, AiStreamEvent::End] =>
            {
                assert_eq!(*status, 201);
                assert_eq!(headers["x-test"], "sent");
                assert_eq!(bytes, b"x");
            }
            _ => panic!("unexpected events: {events:?}"),
        }
        assert_eq!(server.finish().len(), 2);
    }

    #[test]
    fn loopback_requires_opt_in_without_connecting() {
        let local = listener();
        let url = url(&local, "127.0.0.1", "/");
        let err = block_on(request_test(url, "GET".into(), None, None, None)).unwrap_err();
        assert!(err.contains("requires explicit opt-in"));
        assert_untouched(&local);
    }

    #[test]
    fn client_cache_keys_the_full_vetted_address_set_and_expires_entries() {
        let state = NetState::default();
        let target = Url::parse("https://example.test").unwrap();
        let a = "1.1.1.1".parse().unwrap();
        let b = "8.8.8.8".parse().unwrap();
        block_on(state.client(&target, vec![a, b], None)).unwrap();
        block_on(state.client(&target, vec![b, a], None)).unwrap();
        assert_eq!(state.clients.lock().unwrap().len(), 1);
        block_on(state.client(&target, vec![a], None)).unwrap();
        block_on(state.client(&target, vec![a], Some(HEADER_TIMEOUT))).unwrap();
        assert_eq!(state.clients.lock().unwrap().len(), 3);
        state.clients.lock().unwrap()[0].1 -= HEADER_TIMEOUT;
        block_on(state.client(&target, vec![a], None)).unwrap();
        assert_eq!(state.clients.lock().unwrap().len(), 2);

        // Losing the build race must not add a second entry for the same key.
        let key = |host: &str| ClientKey {
            host: host.into(),
            ips: vec![a],
            timeout: None,
        };
        let build = || hop_client(vec![a], None).unwrap();
        state.insert_client(key("example.test"), build());
        assert_eq!(state.clients.lock().unwrap().len(), 2);
        for i in 0..MAX_CLIENTS * 2 {
            state.insert_client(key(&i.to_string()), build());
        }
        assert_eq!(state.clients.lock().unwrap().len(), MAX_CLIENTS);
    }

    #[test]
    fn fake_dns_is_pinned_and_runs_once_per_hop() {
        static FIRST_LOOKUPS: AtomicUsize = AtomicUsize::new(0);
        static SECOND_LOOKUPS: AtomicUsize = AtomicUsize::new(0);
        fn counting_lookup(name: &str) -> io::Result<Vec<IpAddr>> {
            match name {
                "a.test" => &FIRST_LOOKUPS,
                "b.test" => &SECOND_LOOKUPS,
                _ => panic!("unexpected lookup: {name}"),
            }
            .fetch_add(1, Ordering::Relaxed);
            fake_lookup(name)
        }

        let local = listener();
        let first = url(&local, "a.test", "/first");
        let second = url(&local, "b.test", "/second");
        let server = serve(
            local,
            vec![redirect("302 Found", &second), reply("200 OK", "", "done")],
        );
        let req = parse_request(&first, "GET", None, None).unwrap();
        let response = block_on(send_following(req, true, counting_lookup)).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(FIRST_LOOKUPS.load(Ordering::Relaxed), 1);
        assert_eq!(SECOND_LOOKUPS.load(Ordering::Relaxed), 1);
        let requests = server.finish();
        assert!(requests[0].headers["host"].starts_with("a.test:"));
        assert!(requests[1].headers["host"].starts_with("b.test:"));
        assert_eq!(requests[1].line, "GET /second HTTP/1.1");
    }

    #[test]
    fn mixed_dns_answers_revoke_private_opt_in_for_redirects() {
        fn mixed_lookup(name: &str) -> io::Result<Vec<IpAddr>> {
            let mut ips = fake_lookup(name)?;
            if name == "a.test" {
                ips.push("8.8.8.8".parse().unwrap());
            }
            Ok(ips)
        }

        let local = listener();
        let untouched = listener();
        let first = url(&local, "a.test", "/first");
        let second = url(&untouched, "b.test", "/second");
        let server = serve(local, vec![redirect("302 Found", &second)]);
        let req = parse_request(&first, "GET", None, None).unwrap();
        let err = block_on(send_following(req, true, mixed_lookup)).unwrap_err();
        assert!(
            err.contains("host b.test") && err.contains("requires explicit opt-in"),
            "{err}"
        );
        let requests = server.finish();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].line, "GET /first HTTP/1.1");
        assert_untouched(&untouched);
    }

    #[test]
    fn redirects_vet_dns_and_ipv6_literals() {
        for (destination, blocked_host) in [
            ("http://meta.test/", "meta.test"),
            ("http://[fd00:ec2::254]/", "[fd00:ec2::254]"),
            ("http://[::ffff:169.254.169.254]/", "[::ffff:a9fe:a9fe]"),
        ] {
            let local = listener();
            let first = url(&local, "127.0.0.1", "/first");
            let server = serve(local, vec![redirect("302 Found", destination)]);
            let req = parse_request(&first, "GET", None, None).unwrap();
            assert_eq!(
                block_on(send_following(req, true, fake_lookup)).unwrap_err(),
                format!("host not allowed: {blocked_host}")
            );
            assert_eq!(server.finish().len(), 1);
        }
    }

    #[test]
    fn cross_origin_redirects_strip_credentials_permanently_on_wire() {
        let local = listener();
        let first = url(&local, "a.test", "/first");
        let second = url(&local, "b.test", "/second");
        let third = url(&local, "a.test", "/third");
        let server = serve(
            local,
            vec![
                redirect("302 Found", &second),
                redirect("302 Found", &third),
                reply("200 OK", "", ""),
            ],
        );
        let credentials = [
            "authorization",
            "cookie",
            "x-api-key",
            "api-key",
            "x-goog-api-key",
            "x-custom-token",
        ];
        let headers = credentials
            .into_iter()
            .chain(["accept"])
            .map(|name| (name.into(), "test-value".into()))
            .collect();
        let req = parse_request(&first, "GET", Some(headers), None).unwrap();
        assert_eq!(
            block_on(send_following(req, true, fake_lookup))
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let requests = server.finish();
        for name in credentials {
            assert_eq!(requests[0].headers[name], "test-value");
        }
        for request in &requests[1..] {
            for name in credentials {
                assert!(
                    !request.headers.contains_key(name),
                    "{} sent {name}",
                    request.line
                );
            }
            assert_eq!(request.headers["accept"], "test-value");
            assert!(!request.headers.contains_key("referer"));
        }
        assert!(requests[1].headers["host"].starts_with("b.test:"));
        assert!(requests[2].headers["host"].starts_with("a.test:"));
        assert_eq!(requests[2].line, "GET /third HTTP/1.1");
    }

    #[test]
    fn redirect_replays_or_drops_post_body_on_wire() {
        for (status, preserves_body) in [("307 Temporary Redirect", true), ("302 Found", false)] {
            let local = listener();
            let first = url(&local, "127.0.0.1", "/first");
            let server = serve(
                local,
                vec![redirect(status, "/second"), reply("200 OK", "", "")],
            );
            let headers = PAYLOAD_HEADERS
                .map(|name| (name.into(), "test-value".into()))
                .into();
            let response = block_on(request_test(
                first,
                "POST".into(),
                Some(headers),
                Some(b"payload".to_vec()),
                Some(true),
            ))
            .unwrap();
            assert_eq!(response.status, 200);
            let requests = server.finish();
            assert_eq!(requests[0].body, b"payload");
            if preserves_body {
                assert_eq!(requests[1].line, "POST /second HTTP/1.1");
                assert_eq!(requests[1].body, b"payload");
            } else {
                assert_eq!(requests[1].line, "GET /second HTTP/1.1");
                assert!(requests[1].body.is_empty());
            }
            for name in PAYLOAD_HEADERS {
                assert_eq!(requests[1].headers.contains_key(name), preserves_body);
            }
        }
    }

    #[test]
    fn redirect_limit_allows_ten_and_refuses_the_eleventh() {
        for last_hop_redirects in [false, true] {
            let local = listener();
            let untouched = listener();
            let first = url(&local, "127.0.0.1", "/0");
            let mut responses: Vec<_> = (1..=10)
                .map(|hop| redirect("302 Found", &format!("/{hop}")))
                .collect();
            if last_hop_redirects {
                responses.push(redirect("302 Found", &url(&untouched, "127.0.0.1", "/")));
            } else {
                responses.push(reply("200 OK", "", ""));
            }
            let server = serve(local, responses);
            let result = block_on(request_test(first, "GET".into(), None, None, Some(true)));
            if last_hop_redirects {
                assert_eq!(result.unwrap_err(), "too many redirects");
            } else {
                assert_eq!(result.unwrap().status, 200);
            }
            let requests = server.finish();
            assert_eq!(requests.len(), 11);
            for (hop, request) in requests.iter().enumerate() {
                assert_eq!(request.line, format!("GET /{hop} HTTP/1.1"));
            }
            assert_untouched(&untouched);
        }
    }

    fn assert_stream_error(
        url: String,
        headers: Option<HashMap<String, String>>,
        received_headers: bool,
    ) -> String {
        let (channel, events) = event_channel();
        let error = block_on(stream_test(
            url,
            "GET".into(),
            headers,
            None,
            Some(true),
            channel,
        ))
        .unwrap_err();
        let events: Vec<_> = events.try_iter().collect();
        let mut events = events.as_slice();
        if received_headers {
            let [AiStreamEvent::Headers { status: 200, .. }, rest @ ..] = events else {
                panic!("expected response headers before failure: {events:?}");
            };
            events = rest;
            while let [AiStreamEvent::Chunk { .. }, rest @ ..] = events {
                events = rest;
            }
        }
        assert!(
            matches!(events, [AiStreamEvent::Error { message }] if message == &error),
            "{events:?}"
        );
        error
    }

    #[test]
    fn stream_failures_emit_one_matching_error() {
        assert_stream_error("not a url".into(), None, false);
        assert_stream_error("http://metadata./".into(), None, false);
        assert_stream_error("http://[fd00:ec2::254]/".into(), None, false);

        let untouched = listener();
        let headers = [("x-test".into(), "injected\r\n".into())].into();
        assert_stream_error(url(&untouched, "127.0.0.1", "/"), Some(headers), false);
        assert_untouched(&untouched);

        let local = listener();
        let first = url(&local, "127.0.0.1", "/");
        let server = serve(
            local,
            vec![redirect("302 Found", "http://user:secret@127.0.0.1/")],
        );
        assert_stream_error(first, None, false);
        assert_eq!(server.finish().len(), 1);
    }

    #[test]
    fn cancelled_streams_emit_no_error_frame() {
        let state = NetState::default();
        for cancel in [true, false] {
            if cancel {
                state.cancel("id".into());
            }
            let mut flight = state.register(Some("id".into())).unwrap();
            let (channel, events) = event_channel();
            let error = redirect_mode(Some("invalid")).err().unwrap();
            let result = block_on(stream_request(
                Err(error.clone()),
                false,
                RequestPolicy::default(),
                tokio::time::Instant::now() + STREAM_TOTAL_TIMEOUT,
                &mut flight,
                &channel,
            ));
            drop(flight);
            let events: Vec<_> = events.try_iter().collect();
            if cancel {
                assert!(result.is_ok() && events.is_empty(), "{events:?}");
            } else {
                assert_eq!(result.unwrap_err(), error);
                assert!(
                    matches!(&events[..], [AiStreamEvent::Error { message }] if *message == error),
                    "{events:?}"
                );
            }
            let flights = state.in_flight.lock().unwrap();
            assert!(flights.active.is_empty());
            assert_eq!(flights.active_count, 0);
        }
    }

    #[test]
    fn outbound_send_and_model_ping_errors_redact_urls() {
        let local = listener();
        let endpoint = url(&local, "127.0.0.1", "/ai?token=secret");
        let base = url(&local, "127.0.0.1", "/secret");
        let server = serve(local, vec![String::new(), String::new()]);

        let req = parse_request(&endpoint, "GET", None, None).unwrap();
        let send_error = block_on(send_following(req, true, system_lookup)).unwrap_err();
        let ping_error = block_on(ping(&NetState::default(), &base)).unwrap_err();
        for error in [send_error, ping_error] {
            assert!(error.starts_with("error sending request"), "{error}");
            assert!(!error.contains("secret"), "{error}");
        }
        let requests = server.finish();
        assert_eq!(requests[0].line, "GET /ai?token=secret HTTP/1.1");
        assert_eq!(requests[1].line, "GET /secret/models HTTP/1.1");
    }

    #[test]
    fn truncated_body_errors_redact_buffered_and_streamed_urls() {
        let local = listener();
        let endpoint = url(&local, "127.0.0.1", "/?token=secret");
        let response = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 10\r\n\r\nx";
        let server = serve(local, vec![response.into(), response.into()]);

        let buffered_error = block_on(request_test(
            endpoint.clone(),
            "GET".into(),
            None,
            None,
            Some(true),
        ))
        .unwrap_err();
        let stream_error = assert_stream_error(endpoint, None, true);
        for error in [buffered_error, stream_error] {
            assert!(error.starts_with("error decoding response body"), "{error}");
            assert!(!error.contains("secret"), "{error}");
        }
        assert_eq!(server.finish().len(), 2);
    }

    #[test]
    fn stream_stops_sending_when_the_channel_rejects_headers_or_a_chunk() {
        for fail_on_headers in [true, false] {
            let local = listener();
            let endpoint = url(&local, "127.0.0.1", "/");
            let server = serve(local, vec![reply("200 OK", "", "x")]);
            let (tx, rx) = mpsc::channel();
            let channel = Channel::new(move |payload| {
                let event = decode_frame(payload);
                let reject = matches!(
                    (&event, fail_on_headers),
                    (AiStreamEvent::Headers { .. }, true) | (AiStreamEvent::Chunk { .. }, false)
                );
                tx.send(event).unwrap();
                if reject {
                    return Err(tauri::Error::Io(io::ErrorKind::BrokenPipe.into()));
                }
                Ok(())
            });

            let result = block_on(stream_test(
                endpoint,
                "GET".into(),
                None,
                None,
                Some(true),
                channel,
            ));
            assert_eq!(result, Ok(()));
            let events: Vec<_> = rx.try_iter().collect();
            assert!(
                matches!(
                    (fail_on_headers, events.as_slice()),
                    (true, [AiStreamEvent::Headers { .. }])
                        | (
                            false,
                            [AiStreamEvent::Headers { .. }, AiStreamEvent::Chunk { .. }]
                        )
                ),
                "{events:?}"
            );
            assert_eq!(server.finish().len(), 1);
        }
    }

    #[test]
    fn model_ping_does_not_follow_redirects_and_refuses_metadata() {
        let local = listener();
        let untouched = listener();
        let base = url(&local, "127.0.0.1", "/v1/");
        let destination = url(&untouched, "127.0.0.1", "/");
        let server = serve(local, vec![redirect("302 Found", &destination)]);
        assert_eq!(block_on(ping(&NetState::default(), &base)), Ok(302));
        assert_eq!(server.finish()[0].line, "GET /v1/models HTTP/1.1");
        assert_untouched(&untouched);
        for base in ["http://169.254.169.254", "http://[fd00:ec2::254]"] {
            assert!(block_on(ping(&NetState::default(), base))
                .unwrap_err()
                .starts_with("host not allowed:"));
        }
    }

    #[test]
    fn proxy_environment_is_bypassed() {
        const CHILD_MARKER: &str = "FORK_ADE_PROXY_TEST_CHILD";

        if std::env::var_os(CHILD_MARKER).is_some() {
            let local = listener();
            let base = url(&local, "127.0.0.1", "");
            let server = serve(
                local,
                vec![
                    reply("200 OK", "", "direct"),
                    reply("204 No Content", "", ""),
                ],
            );
            block_on(async {
                tokio::time::timeout(IO_TIMEOUT, async {
                    let control = Client::new()
                        .get(format!("{base}/control"))
                        .send()
                        .await
                        .unwrap();
                    assert_eq!(control.text().await.unwrap(), "proxy");
                    let req = parse_request(&format!("{base}/ai"), "GET", None, None).unwrap();
                    let response = send_following(req, true, system_lookup).await.unwrap();
                    assert_eq!(response.text().await.unwrap(), "direct");
                    assert_eq!(ping(&NetState::default(), &base).await, Ok(204));
                })
                .await
                .unwrap();
            });
            let requests = server.finish();
            assert_eq!(requests[0].line, "GET /ai HTTP/1.1");
            assert_eq!(requests[1].line, "GET /models HTTP/1.1");
            return;
        }

        let trap = listener();
        let proxy = url(&trap, "127.0.0.1", "");
        let server = serve(
            trap.try_clone().unwrap(),
            vec![reply("200 OK", "", "proxy")],
        );
        let (_, module_name) = module_path!().split_once("::").unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap());
        child.args([
            "--exact",
            &format!("{module_name}::proxy_environment_is_bypassed"),
            "--nocapture",
        ]);
        child.env(CHILD_MARKER, "1");
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            child.env(name, &proxy);
        }
        for name in ["NO_PROXY", "no_proxy", "REQUEST_METHOD"] {
            child.env_remove(name);
        }
        let output = child.output().unwrap();
        assert!(
            output.status.success(),
            "proxy test child failed ({})\n{}\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let requests = server.finish();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].line.starts_with("GET http://127.0.0.1:"));
        assert!(requests[0].line.ends_with("/control HTTP/1.1"));
        assert_untouched(&trap);
    }
}
