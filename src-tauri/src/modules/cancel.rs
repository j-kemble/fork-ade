// Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md.
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(120);
const CAP: usize = 1024;
pub(crate) const MAX_ID_BYTES: usize = 128;

#[derive(Default)]
pub(crate) struct EarlyCancels(VecDeque<(String, Instant)>);

impl EarlyCancels {
    fn expire(&mut self) {
        self.0.retain(|(_, time)| time.elapsed() < TTL);
    }

    pub(crate) fn record(&mut self, id: String) {
        if id.len() > MAX_ID_BYTES {
            return;
        }
        self.expire();
        self.0.retain(|(pending, _)| *pending != id);
        if self.0.len() >= CAP {
            log::warn!("too many early cancellations, dropping the oldest one");
            self.0.pop_front();
        }
        self.0.push_back((id, Instant::now()));
    }

    pub(crate) fn take(&mut self, id: &str) -> bool {
        self.expire();
        let previous = self.0.len();
        self.0.retain(|(pending, _)| pending != id);
        previous != self.0.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn early_cancellations_are_bounded_and_one_shot() {
        let mut cancellations = EarlyCancels::default();
        for i in 0..CAP + 6 {
            cancellations.record(i.to_string());
        }
        let last = (CAP + 5).to_string();
        assert!(!cancellations.take("0"));
        assert!(cancellations.take(&last));
        assert!(!cancellations.take(&last));
        assert_eq!(cancellations.0.len(), CAP - 1);
    }

    #[test]
    fn repeated_cancellations_of_one_id_do_not_evict_others() {
        let mut cancellations = EarlyCancels::default();
        cancellations.record("other".into());
        for _ in 0..CAP * 2 {
            cancellations.record("noisy".into());
        }
        assert_eq!(cancellations.0.len(), 2);
        assert!(cancellations.take("other"));
        assert!(cancellations.take("noisy"));
    }

    #[test]
    fn oversized_ids_are_ignored() {
        let mut cancellations = EarlyCancels::default();
        cancellations.record("a".repeat(MAX_ID_BYTES + 1));
        assert!(cancellations.0.is_empty());
        cancellations.record("a".repeat(MAX_ID_BYTES));
        assert_eq!(cancellations.0.len(), 1);
    }

    #[test]
    fn early_cancellations_expire() {
        let mut cancellations = EarlyCancels::default();
        cancellations.record("old".into());
        cancellations.0[0].1 -= TTL;
        assert!(!cancellations.take("old"));
    }
}
