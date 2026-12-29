//! YouTick viewer testnet only. BLS verifier adapted from yt-bls-testnet-lab
//! 84c290af8734a32eb650bcc00838832c0d89b356, wasm/verifier.rs.
//! The caller can only request CKD domain 2 for the verified viewer path.
#![no_std]
mod history;
mod registry;
use core::arch::wasm32::unreachable;
use history::{HISTORY, WINDOW};
use registry::{SET, UPDATE, VOTERS};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unreachable()
}

const G: usize = 96;
const VK: usize = 21 * G + 9;
const DST: &[u8] = b"bsb22-commitment";

#[link(wasm_import_module = "env")]
extern "C" {
    fn input(reg: u64);
    fn ed25519_verify(sl: u64, sp: u64, ml: u64, mp: u64, kl: u64, kp: u64) -> u64;
    fn register_len(reg: u64) -> u64;
    fn read_register(reg: u64, ptr: u64);
    fn current_account_id(r: u64);
    fn predecessor_account_id(r: u64);
    fn signer_account_id(r: u64);
    fn promise_create(
        target_len: u64,
        target_ptr: u64,
        method_len: u64,
        method_ptr: u64,
        args_len: u64,
        args_ptr: u64,
        amount_ptr: u64,
        gas: u64,
    ) -> u64;
    fn promise_return(index: u64);
    fn block_timestamp() -> u64;
    fn sha256(len: u64, ptr: u64, reg: u64);
    fn storage_read(len: u64, ptr: u64, reg: u64) -> u64;
    fn storage_write(len: u64, ptr: u64, vlen: u64, vptr: u64, reg: u64) -> u64;
    fn bls12381_g1_multiexp(len: u64, ptr: u64, reg: u64) -> u64;
    fn bls12381_p1_sum(len: u64, ptr: u64, reg: u64) -> u64;
    fn bls12381_pairing_check(len: u64, ptr: u64) -> u64;
}
fn ptr(x: &[u8]) -> u64 {
    x.as_ptr() as u64
}
fn register<const N: usize>() -> [u8; N] {
    let mut buf = [0; N];
    unsafe {
        assert_eq!(register_len(0), N as u64);
        read_register(0, buf.as_mut_ptr() as u64)
    }
    buf
}
fn hash(data: &[u8]) -> [u8; 32] {
    unsafe { sha256(data.len() as u64, ptr(data), 0) }
    register()
}
// RFC 9380 expand_message_xmd(SHA-256, 48), as used by gnark's hash-to-field.
fn commitment_scalar(msg: &[u8]) -> [u8; 32] {
    let mut buf = [0u8; 64 + G + 3 + 17];
    buf[64..64 + msg.len()].copy_from_slice(msg);
    let n = 64 + msg.len();
    buf[n + 1] = 48;
    buf[n + 3..n + 19].copy_from_slice(DST);
    buf[n + 19] = 16;
    let b0 = hash(&buf[..n + 20]);
    let mut t = [0u8; 50];
    t[..32].copy_from_slice(&b0);
    t[32] = 1;
    t[33..49].copy_from_slice(DST);
    t[49] = 16;
    let b1 = hash(&t);
    for i in 0..32 {
        t[i] ^= b1[i]
    }
    t[32] = 2;
    let b2 = hash(&t);
    // Public scalar reduction, little-endian limbs. The BLS scalar modulus is below 2^255.
    let modulus = [
        0xffffffff00000001u64,
        0x53bda402fffe5bfe,
        0x3339d80809a1d805,
        0x73eda753299d7d48,
    ];
    let mut x = [0u64; 4];
    for b in b1.iter().chain(&b2[..16]) {
        for j in (0..8).rev() {
            let mut bit = ((b >> j) & 1) as u64;
            for limb in &mut x {
                let high = *limb >> 63;
                *limb = (*limb << 1) | bit;
                bit = high
            }
            let mut diff = [0u64; 4];
            let mut borrow = false;
            for k in 0..4 {
                let (a, b) = x[k].overflowing_sub(modulus[k]);
                let (c, d) = a.overflowing_sub(borrow as u64);
                diff[k] = c;
                borrow = b || d;
            }
            if !borrow {
                x = diff
            }
        }
    }
    let mut scalar = [0; 32];
    for i in 0..4 {
        scalar[8 * i..8 * i + 8].copy_from_slice(&x[i].to_le_bytes())
    }
    scalar
}

fn native(point: &[u8], dst: &mut [u8]) {
    dst.copy_from_slice(point);
}
fn pairs(data: &[u8]) -> bool {
    unsafe {
        return bls12381_pairing_check(data.len() as u64, ptr(data)) == 0;
    }
}
fn check(proof: &[u8], vk: &[u8], inputs: &[[u8; 32]; 8]) -> bool {
    let k = |i: usize| &vk[G * i..G * (i + 1)];
    let g2 = |i: usize| &vk[G * (11 + i * 2)..G * (13 + i * 2)];
    let commitment = &proof[4 * G..5 * G];
    let mut pok = [0; 6 * G];
    native(commitment, &mut pok[..G]);
    native(g2(3), &mut pok[G..3 * G]);
    native(&proof[5 * G..], &mut pok[3 * G..4 * G]);
    native(g2(4), &mut pok[4 * G..]);
    if !pairs(&pok) {
        return false;
    }
    // init only accepts a single commitment with no committed public inputs.
    let extra = commitment_scalar(commitment);
    let mut mult = [0; 9 * (G + 32)];
    for (i, slot) in mult.chunks_exact_mut(G + 32).enumerate() {
        native(k(i + 1), &mut slot[..G]);
        if i == 8 {
            slot[G..].copy_from_slice(&extra)
        } else {
            slot[G..].copy_from_slice(&inputs[i]);
            slot[G..].reverse()
        }
    }
    unsafe {
        if bls12381_g1_multiexp(mult.len() as u64, ptr(&mult), 0) != 0 {
            return false;
        }
    }
    let mut sum = [0; 3 * (G + 1)];
    sum[1..1 + G].copy_from_slice(&register::<G>());
    native(k(0), &mut sum[G + 2..2 * G + 2]);
    native(commitment, &mut sum[2 * G + 3..]);
    unsafe {
        if bls12381_p1_sum(sum.len() as u64, ptr(&sum), 0) != 0 {
            return false;
        }
    }
    let mut main = [0; 12 * G];
    native(&proof[..G], &mut main[..G]);
    native(&proof[G..3 * G], &mut main[G..3 * G]);
    native(&proof[3 * G..4 * G], &mut main[3 * G..4 * G]);
    native(g2(2), &mut main[4 * G..6 * G]);
    main[6 * G..7 * G].copy_from_slice(&register::<G>());
    native(g2(1), &mut main[7 * G..9 * G]);
    native(k(10), &mut main[9 * G..10 * G]);
    native(g2(0), &mut main[10 * G..]);
    pairs(&main)
}

const ACCOUNT: &[u8] = b"yt-viewer-v3.testnet";
const MPC: &[u8] = b"v1.signer-prod.testnet";
const METHOD: &[u8] = b"request_app_private_key";
fn require_self() {
    unsafe {
        for read in [
            current_account_id as unsafe extern "C" fn(u64),
            predecessor_account_id,
            signer_account_id,
        ] {
            read(0);
            assert!(register::<{ ACCOUNT.len() }>() == ACCOUNT);
        }
    }
}

#[no_mangle]
pub extern "C" fn init() {
    require_self();
    unsafe {
        assert_eq!(storage_read(2, ptr(b"vk"), 0), 0);
        input(0);
        let config = register::<{ VK + VOTERS }>();
        let (vk, keys) = config.split_at(VK);
        assert_eq!(&vk[21 * G..], &[0; 9]);
        assert!(registry::voters(keys));
        assert_eq!(
            storage_write(7, ptr(b"oracles"), VOTERS as u64, ptr(keys), 0),
            0
        );
        assert_eq!(
            storage_write(4, ptr(b"jwks"), SET as u64, ptr(&[0; SET]), 0),
            0
        );
        assert_eq!(storage_write(2, ptr(b"vk"), VK as u64, ptr(vk), 0), 0);
        let mut history = [0u8; HISTORY];
        assert_eq!(
            storage_write(
                4,
                ptr(b"seen"),
                HISTORY as u64,
                history.as_mut_ptr() as u64,
                0
            ),
            0
        );
    }
}

// Anyone may deliver two independent votes. No signer, including the
// recovery relayer, can replace the circuit or bypass the quorum.
#[no_mangle]
pub extern "C" fn rotate_verifier() {
    unsafe {
        current_account_id(0);
        assert!(register::<{ ACCOUNT.len() }>() == ACCOUNT);
        input(0);
        let update = register::<UPDATE>();
        assert_eq!(storage_read(7, ptr(b"oracles"), 0), 1);
        let keys = register::<VOTERS>();
        assert_eq!(storage_read(4, ptr(b"jwks"), 0), 1);
        let old = register::<SET>();
        assert!(registry::authorized(
            &update,
            &old,
            &keys,
            block_timestamp() / 1_000_000_000,
            |sig, msg, key| {
                ed25519_verify(64, ptr(sig), msg.len() as u64, ptr(msg), 32, ptr(key)) == 1
            }
        ));
        assert_eq!(
            storage_write(4, ptr(b"jwks"), SET as u64, ptr(&update[..SET]), 0),
            1
        );
    }
}

fn forward(p: &[u8], pk1: &[u8], pk2: &[u8]) {
    const HEX: &[u8] = b"0123456789abcdef";
    let mut id = [0; 64];
    for (i, b) in p.iter().enumerate() {
        id[i * 2] = HEX[(b >> 4) as usize];
        id[i * 2 + 1] = HEX[(b & 15) as usize];
    }
    let mut json = [0; 640];
    let mut end = 0;
    for part in [
        br#"{"request":{"derivation_path":"yt/auth/v3/"#.as_slice(),
        &id,
        br#"","domain_id":2,"app_public_key":{"AppPublicKeyPV":{"pk1":""#,
        pk1,
        br#"","pk2":""#,
        pk2,
        br#""}}}}"#,
    ] {
        json[end..end + part.len()].copy_from_slice(part);
        end += part.len()
    }
    let amount = 1u128.to_le_bytes();
    unsafe {
        let index = promise_create(
            MPC.len() as u64,
            ptr(MPC),
            METHOD.len() as u64,
            ptr(METHOD),
            end as u64,
            ptr(&json),
            ptr(&amount),
            30_000_000_000_000,
        );
        promise_return(index);
    }
}
fn remember(nonce: &[u8; 32], now: u64, until: u64) {
    unsafe { assert_eq!(storage_read(4, ptr(b"seen"), 0), 1) }
    let mut entries = register::<HISTORY>();
    assert!(history::insert(&mut entries, nonce, now, until));
    unsafe {
        assert_eq!(
            storage_write(4, ptr(b"seen"), HISTORY as u64, ptr(&entries), 0),
            1
        );
    }
}

fn verify_call() -> bool {
    require_self();

    let mut data = [0u8; 82 + 300 + 6 * G];
    unsafe { input(0) }
    let len = unsafe { register_len(0) } as usize;
    if len > data.len() || len < 82 + 6 * G {
        return false;
    }
    unsafe { read_register(0, data.as_mut_ptr() as u64) }
    let iat = u64::from_le_bytes(data[..8].try_into().unwrap());
    let exp = u64::from_le_bytes(data[40..48].try_into().unwrap());
    let now = unsafe { block_timestamp() } / 1_000_000_000;
    if iat < 1_000_000_000
        || iat > 9_999_999_879
        || iat > now
        || now - iat >= WINDOW
        || exp <= now
        || exp > 9_999_999_999
    {
        return false;
    }
    let (n, m) = (data[48] as usize, data[49] as usize);
    if n > 150 || m > 150 || len != 82 + n + m + 6 * G {
        return false;
    }
    let (a, b) = (&data[50..50 + n], &data[50 + n..50 + n + m]);
    if !(71..=81).contains(&n) || !(131..=146).contains(&m) || !a.starts_with(b"bls12381g1:")
        || !b.starts_with(b"bls12381g2:")
        || !a[11..]
            .iter()
            .chain(&b[11..])
            .all(|c| matches!(c, b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z'))
    {
        return false;
    }
    // The local relayer separately validates the canonical ephemeral key pair.
    let mut transcript = [0; 512];
    let mut off = 0;
    for part in [
        br#"["youtick.auth.v3","testnet","isolated-lab",""#.as_slice(),
        ACCOUNT,
        br#"","ckd-2","yt-auth",""#,
        a,
        br#"",""#,
        b,
        br#""]"#,
    ] {
        transcript[off..off + part.len()].copy_from_slice(part);
        off += part.len()
    }
    let nonce = hash(&transcript[..off]);
    let key = &data[50 + n + m..82 + n + m];
    unsafe {
        assert_eq!(storage_read(4, ptr(b"jwks"), 0), 1);
    }
    if !registry::accepts(&register::<SET>(), now, key) {
        return false;
    }
    let mut fields = [[0u8; 32]; 8];
    fields[6][16..].copy_from_slice(&key[..16]);
    fields[7][16..].copy_from_slice(&key[16..]);
    fields[0][24..].copy_from_slice(&iat.to_be_bytes());
    fields[1][24..].copy_from_slice(&exp.to_be_bytes());
    fields[2][16..].copy_from_slice(&nonce[..16]);
    fields[3][16..].copy_from_slice(&nonce[16..]);
    fields[4][16..].copy_from_slice(&data[8..24]);
    fields[5][16..].copy_from_slice(&data[24..40]);
    if unsafe { storage_read(2, ptr(b"vk"), 0) } != 1 {
        return false;
    }
    if !check(&data[len - 6 * G..len], &register::<VK>(), &fields) {
        return false;
    }
    remember(&nonce, now, exp.min(iat + WINDOW));
    forward(&data[8..40], a, b);
    true
}
#[no_mangle]
pub extern "C" fn recover() {
    assert!(verify_call());
}
