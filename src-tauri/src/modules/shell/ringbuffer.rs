// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::collections::VecDeque;

/// Byte-oriented bounded ring buffer with monotonic offsets.
///
/// Callers tail the buffer using `since_offset`: each `push` advances
/// `next_offset` by the number of bytes appended, even when older bytes are
/// dropped to fit the cap. `read_from(since)` returns the slice of bytes from
/// the requested offset (clamped to whatever is still resident) plus the new
/// offset for the next call.
pub struct BoundedRingBuffer {
    buf: VecDeque<u8>,
    cap: usize,
    next_offset: u64,
    /// Bytes that were dropped to keep the buffer ≤ cap. Helps the caller
    /// detect overflow ("you missed N bytes").
    dropped: u64,
}

impl BoundedRingBuffer {
    pub fn new(cap: usize) -> Self {
        Self {
            buf: VecDeque::with_capacity(cap.min(64 * 1024)),
            cap,
            next_offset: 0,
            dropped: 0,
        }
    }

    pub fn push(&mut self, data: &[u8]) {
        self.next_offset = self.next_offset.saturating_add(data.len() as u64);
        if data.len() >= self.cap {
            // Incoming chunk alone exceeds cap: keep only its tail.
            let keep_from = data.len() - self.cap;
            self.dropped = self
                .dropped
                .saturating_add((self.buf.len() + keep_from) as u64);
            self.buf.clear();
            self.buf.extend(&data[keep_from..]);
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.cap);
        if overflow > 0 {
            self.buf.drain(..overflow);
            self.dropped = self.dropped.saturating_add(overflow as u64);
        }
        self.buf.extend(data);
    }

    pub fn read_from(&self, since: u64) -> (Vec<u8>, u64, u64) {
        self.read_bounded(Some(since), self.cap)
    }

    pub fn read_bounded(&self, since: Option<u64>, limit: usize) -> (Vec<u8>, u64, u64) {
        let oldest = self.next_offset.saturating_sub(self.buf.len() as u64);
        let start = since
            .unwrap_or_else(|| self.next_offset.saturating_sub(limit as u64))
            .clamp(oldest, self.next_offset);
        let skip = (start - oldest) as usize;
        let take = limit.min(self.buf.len() - skip);
        let bytes = self.buf.range(skip..skip + take).copied().collect();
        (bytes, start + take as u64, self.dropped)
    }
}

#[cfg(test)]
mod tests {
    use super::BoundedRingBuffer;

    #[test]
    fn bounds_tail_and_incremental_log_reads() {
        let mut buf = BoundedRingBuffer::new(16);
        buf.push(b"0123456789");
        assert_eq!(buf.read_bounded(None, 4), (b"6789".to_vec(), 10, 0));
        assert_eq!(buf.read_bounded(Some(0), 4), (b"0123".to_vec(), 4, 0));
        assert_eq!(buf.read_bounded(Some(4), 4), (b"4567".to_vec(), 8, 0));
    }

    #[test]
    fn read_from_returns_all_when_within_cap() {
        let mut buf = BoundedRingBuffer::new(16);
        buf.push(b"hello world");
        let (bytes, off, dropped) = buf.read_from(0);
        assert_eq!(bytes, b"hello world");
        assert_eq!(off, 11);
        assert_eq!(dropped, 0);
    }

    #[test]
    fn read_from_skips_consumed_prefix() {
        let mut buf = BoundedRingBuffer::new(16);
        buf.push(b"hello world");
        let (bytes, off, _) = buf.read_from(6);
        assert_eq!(bytes, b"world");
        assert_eq!(off, 11);
    }

    #[test]
    fn read_from_handles_wraparound() {
        let mut buf = BoundedRingBuffer::new(8);
        buf.push(b"abcdefgh");
        buf.push(b"ijkl");
        let (bytes, off, dropped) = buf.read_from(0);
        assert_eq!(bytes, b"efghijkl");
        assert_eq!(off, 12);
        assert_eq!(dropped, 4);
    }

    #[test]
    fn read_from_clamps_to_oldest() {
        let mut buf = BoundedRingBuffer::new(8);
        buf.push(b"abcdefgh");
        buf.push(b"ijkl");
        let (bytes, _, _) = buf.read_from(0);
        let (bytes2, _, _) = buf.read_from(99);
        assert_eq!(bytes, b"efghijkl");
        assert!(bytes2.is_empty());
    }

    #[test]
    fn push_larger_than_cap_keeps_tail() {
        let mut buf = BoundedRingBuffer::new(4);
        buf.push(b"abcdefgh");
        let (bytes, off, dropped) = buf.read_from(0);
        assert_eq!(bytes, b"efgh");
        assert_eq!(off, 8);
        assert_eq!(dropped, 4);
    }
}
