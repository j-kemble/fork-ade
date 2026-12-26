<!-- Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md. -->
# Security model

This guide elaborates on `FORK-ADE.md`. If anything here conflicts with `FORK-ADE.md`, `FORK-ADE.md` wins.

Fork ADE runs shells, reads and writes files, and sends data to AI providers. The security model is defense-in-depth: no single guard is enough, so every boundary validates input before acting on it.

## Boundaries

The main trust boundaries are:

1. **IPC boundary** - commands registered in `src-tauri/src/lib.rs`, gated by `src-tauri/capabilities/default.json`.
2. **File-system boundary** - AI tools go through `src/modules/ai/lib/security.ts`; PTY spawn goes through the workspace authorization registry.
3. **Network boundary** - AI HTTP proxy in `src-tauri/src/modules/net.rs` with SSRF and DNS-rebinding defenses.
4. **Secret-storage boundary** - keys live in the OS keychain, never on disk or in `localStorage`.
5. **Terminal escape-sequence boundary** - OSC sequences are parsed and acted on, but never blindly trusted to mutate state.

## Secret-path deny-list

`src/modules/ai/lib/security.ts` refuses reads and writes of obvious secret paths. This applies **on both read and write** and must never be bypassed.

Blocked categories include:

- Files: `.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `known_hosts`, `credentials`, `service-account*.json`, and similar.
- Directories: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.config/gh`, `~/.git`, system dirs (`/etc`, `/proc`, `/sys`), and Windows credential stores.
- System write prefixes: `/etc/`, `/var/db/`, `/usr/bin/`, `/windows/`, `/program files/`, etc.

The comparison surface normalizes paths: backslashes to forward slashes, strips Windows drive letters, strips NTFS alternate data streams, strips trailing dots/spaces, lowercases, and collapses duplicate slashes. Protected directories are matched as exact path or descendant, not raw substring.

`checkReadableCanonical` and `checkWritableCanonical` also canonicalize the path and re-check the resolved form so a symlink at an innocent path pointing into `~/.ssh` is caught.

AI reads and listings also pass `excludeSecrets` to `fs_read_file` and `fs_read_dir`. Rust then applies its own copy of the deny-list (`src-tauri/src/modules/fs/secret_path.rs`) to the file it actually opened, so a path swapped after the check is refused. The editor does not pass it, so users can open their own secret files. Both copies of the deny-list are tested against `secret_path_cases.json`.

## Workspace authorization registry

`WorkspaceRegistry` (`src-tauri/src/modules/workspace.rs:20`) tracks directories that PTY spawn, git commands, and AI tools are allowed to operate in.

- `workspace_authorize` adds a directory.
- `authorize_spawn_cwd` rejects a spawn cwd outside an authorized root.
- `authorize_user_spawn_cwd` registers the user's chosen cwd as a new root instead of rejecting it.
- The registry is bootstrapped with the launch directory and the user's home directory (`workspace.rs:135`).

This is the allow side of the file-system boundary. Any new feature that spawns a shell or mutates files outside the current workspace must interact with this registry.

## AI tool approval flow

In `src/modules/ai/tools/tools.ts`:

- Read-only tools (`read_file`, `list_directory`, `grep`, `glob`) auto-execute after passing the deny-list.
- Mutating tools (`write_file`, `edit`, `multi_edit`, `create_directory`, `run_command`, `shell_session_run`, `shell_bg_spawn`) set `needsApproval: true`. The AI SDK pauses and surfaces a `tool-approval-request` part rendered as a confirmation card.
- `edit` / `multi_edit` enforce a read-before-edit invariant: the model must have read the file earlier in the session.

Auto-send after approval uses `lastAssistantMessageIsCompleteWithApprovalResponses`.

## SSRF and DNS rebinding defense

`src-tauri/src/modules/net.rs` validates every AI request hop before connecting, including redirects. It accepts HTTP and HTTPS URLs without userinfo, rejects known metadata hostnames, and resolves each hostname once per hop. It vets every returned IP or the literal IP in the URL. Any blocked address, including metadata, link-local, and reserved ranges, rejects the entire destination. Private and loopback addresses require explicit opt-in. If any vetted address on a hop is public, the remaining hops lose that opt-in.

Each hop gets its own reqwest client. `PinnedResolver` supplies only vetted addresses to prevent DNS rebinding, and `.no_proxy()` ensures the client connects directly. Local-model pings use the same URL, address, and connection checks with private and loopback access enabled and redirects disabled.

The AI proxy follows up to ten redirects and rejects HTTPS-to-HTTP downgrades. On a change of scheme, host, or port, it keeps only `Accept`, `Accept-Language`, `Content-Type`, `Content-Encoding`, and `User-Agent` from the current request headers. Stripped headers stay removed for the rest of the chain. The proxy never generates a `Referer` header.

The proxy replays the current method and body on 307 and 308 redirects, and on 301 and 302 redirects for non-POST methods. It refuses such a redirect when it would send a body to another origin. On every 303 and on 301 or 302 after POST, the proxy drops the body and removes `Content-Type`, `Content-Encoding`, `Content-Language`, and `Content-Location`. It switches the method to GET in those cases and preserves HEAD on 303.

## Secret storage

API keys are stored via `secrets_*` commands (`src-tauri/src/modules/secrets.rs`):

- macOS: Keychain via `keyring`
- Windows: Credential Manager via `keyring`
- Linux: a JSON file in the app's local data dir with mode `0600` (atomic write to a temporary file then rename, serialized across processes by a lock on `secrets.json.lock`)

Service constant: `fork-ade-ai`. Keys never touch disk outside the keychain/Linux secrets file, never go in `localStorage`, and never appear in logs.

## OSC trust gating

The terminal parses OSC sequences from the PTY byte stream:

- **OSC 7** updates the tab cwd.
- **OSC 133 A/B/C/D** marks prompt/command boundaries.
- **OSC 777** is used by the agent detector to signal coding-agent state transitions.

The agent detector (`src-tauri/src/modules/pty/agent_detect.rs`) is armed by `OSC 133;C;<cmd>` or by a self-armed marker and emits `fork-ade:agent-signal` events. It is driven **only by OSC sequences**, never by raw output, so a repainting TUI never flaps.

## Invariants

- The deny-list in `security.ts` applies on both read and write. Never bypass it.
- New file-system-touching commands must respect the workspace authorization registry.
- New network-facing commands must go through the `net.rs` proxy or enforce the same IP classification, DNS pinning, per-hop redirect validation, and proxy bypass.
- New plugin APIs must be added to `src-tauri/capabilities/default.json`.
- Keys, tokens, and credentials stay in the keychain / Linux secrets file.

## See also

- [`FORK-ADE.md`](../../FORK-ADE.md) - the architecture source of truth
- [`docs/README.md`](../README.md) - index of contributor guides
- [Two-process model](two-process-model.md) - IPC boundary and command catalog
- [AI subsystem](ai-subsystem.md) - tools, approval flow, and provider handling
