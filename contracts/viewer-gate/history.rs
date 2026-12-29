// A fixed-size nonce set bounds storage for the lifetime of the account.
// A full set rejects new work until a slot expires. Never evict a live nonce.
pub const WINDOW: u64 = 300;
const ENTRY: usize = 8 + 32;
pub const HISTORY: usize = 1024 * ENTRY;

pub fn insert(entries: &mut [u8; HISTORY], nonce: &[u8; 32], now: u64, until: u64) -> bool {
    if until <= now || until - now > WINDOW {
        return false;
    }
    let mut available = None;
    for (i, entry) in entries.chunks_exact(ENTRY).enumerate() {
        let expires = u64::from_le_bytes(entry[..8].try_into().unwrap());
        if expires <= now {
            available.get_or_insert(i);
        } else if &entry[8..] == nonce {
            return false;
        }
    }
    let Some(slot) = available else {
        return false;
    };
    let offset = slot * ENTRY;
    entries[offset..offset + 8].copy_from_slice(&until.to_le_bytes());
    entries[offset + 8..offset + ENTRY].copy_from_slice(nonce);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_table_preserves_every_live_record_until_expiry() {
        let mut history = [0; HISTORY];
        for i in 0..1024u64 {
            let mut id = [0; 32];
            id[..8].copy_from_slice(&i.to_le_bytes());
            assert!(insert(&mut history, &id, 10, if i == 0 { 11 } else { 310 }));
        }
        let full = history;
        assert!(!insert(&mut history, &[9; 32], 10, 40));
        assert!(history == full);
        let mut last = [0; 32];
        last[..8].copy_from_slice(&1023u64.to_le_bytes());
        assert!(!insert(&mut history, &last, 11, 100));
        assert!(history == full);
        assert!(insert(&mut history, &[9; 32], 11, 100));
        assert!(!insert(&mut history, &[9; 32], 12, 120));
        assert!(history[ENTRY..] == full[ENTRY..]);
        assert!(insert(&mut history, &last, 310, 610));
    }

    #[test]
    fn invalid_windows_never_consume_storage() {
        let mut history = [0; HISTORY];
        for until in [99, 100, 401, u64::MAX] {
            assert!(!insert(&mut history, &[8; 32], 100, until));
        }
        assert!(history == [0; HISTORY]);
    }
}
