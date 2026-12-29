// Fixed-size signed snapshots. The signature covers the full set, including
// removals, so a publisher cannot assemble a set from unrelated votes.
pub const DOMAIN: &[u8] = b"youtick.google-jwks.v1|testnet|yt-viewer-v3.testnet|RS256|65537|";
pub const SET: usize = 8 + 1 + 8 * 32;
pub const VOTERS: usize = 3 * 32;
pub const UPDATE: usize = SET + 2 * 65;
const PERIOD: u64 = 300;

fn epoch(set: &[u8]) -> u64 {
    u64::from_le_bytes(set[..8].try_into().unwrap())
}

pub fn voters(keys: &[u8]) -> bool {
    keys.len() == VOTERS
        && keys.chunks_exact(32).all(|key| key != [0; 32])
        && keys[..32] != keys[32..64]
        && keys[..32] != keys[64..]
        && keys[32..64] != keys[64..]
}

pub fn accepts(set: &[u8; SET], now: u64, key: &[u8]) -> bool {
    let current = now / PERIOD;
    let issued = epoch(set);
    issued > 0
        && issued <= current
        && current - issued <= 1
        && set[9..]
            .chunks_exact(32)
            .take(set[8] as usize)
            .any(|k| k == key)
}

pub fn authorized(
    update: &[u8; UPDATE],
    old: &[u8; SET],
    keys: &[u8; VOTERS],
    now: u64,
    verify: impl Fn(&[u8], &[u8], &[u8]) -> bool,
) -> bool {
    let set = &update[..SET];
    if epoch(set) != now / PERIOD || epoch(set) <= epoch(old) || !(1..=8).contains(&set[8]) {
        return false;
    }
    let mut last = [0u8; 32];
    for (i, key) in set[9..].chunks_exact(32).enumerate() {
        if i < set[8] as usize {
            if key <= last.as_slice() {
                return false;
            }
            last.copy_from_slice(key);
        } else if key != [0; 32] {
            return false;
        }
    }
    if update[SET] >= update[SET + 65] || update[SET + 65] >= 3 {
        return false;
    }
    let mut msg = [0; DOMAIN.len() + SET];
    msg[..DOMAIN.len()].copy_from_slice(DOMAIN);
    msg[DOMAIN.len()..].copy_from_slice(set);
    update[SET..].chunks_exact(65).all(|vote| {
        let offset = vote[0] as usize * 32;
        verify(&vote[1..], &msg, &keys[offset..offset + 32])
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quorum_order_retirement_and_expiry() {
        let mut keys = [1; VOTERS];
        assert!(!voters(&keys));
        keys[32..64].fill(2);
        keys[64..].fill(3);
        assert!(voters(&keys));
        let mut packet = [0; UPDATE];
        packet[0] = 4;
        packet[8] = 1;
        packet[9..41].fill(7);
        packet[SET + 65] = 2;
        let old = [0; SET];
        let valid = |p: &[u8; UPDATE], at| {
            authorized(p, &old, &keys, at, |_, msg, k| {
                msg.starts_with(DOMAIN) && (k[0] == 1 || k[0] == 3)
            })
        };
        assert!(valid(&packet, 1200));
        assert!(!valid(&packet, 1199));
        assert!(!valid(&packet, 1500));
        let set = packet[..SET].try_into().unwrap();
        assert!(accepts(&set, 1799, &[7; 32]));
        assert!(!accepts(&set, 1800, &[7; 32]));
        assert!(!accepts(&set, 1200, &[0; 32]));
        assert!(!authorized(&packet, &set, &keys, 1200, |_, _, _| true));
        for (index, value) in [
            (SET + 65, 0),
            (SET + 65, 3),
            (SET, 1),
            (8, 9),
            (8, 0),
            (41, 7),
        ] {
            let mut bad = packet;
            bad[index] = value;
            assert!(!valid(&bad, 1200));
        }
    }
}
