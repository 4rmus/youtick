import { bytes, valid } from './salt-store';

export interface ViewerProof {
    p: string;
    points: string;
    keyHash: string;
    iat: number;
    exp: number;
    pk1: string;
    pk2: string;
}

// Binary viewer-gate ABI. No token, salt, Google subject or private key.
export function recoveryPacket(proof: ViewerProof) {
    const { p, points, keyHash, iat, exp, pk1, pk2 } = proof;
    if (!valid(p, 64) || !valid(keyHash, 64) || !valid(points, 1152)
        || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat < 1e9 || exp <= iat || exp > 9999999999
        || typeof pk1 !== 'string' || !/^bls12381g1:[1-9A-HJ-NP-Za-km-z]{60,70}$/.test(pk1)
        || typeof pk2 !== 'string' || !/^bls12381g2:[1-9A-HJ-NP-Za-km-z]{120,135}$/.test(pk2)) {
        throw new Error('invalid_viewer_proof');
    }
    const raw = new Uint8Array(82 + pk1.length + pk2.length + 576);
    const v = new DataView(raw.buffer);
    v.setBigUint64(0, BigInt(iat), true);
    raw.set(bytes(p, 32), 8);
    v.setBigUint64(40, BigInt(exp), true);
    raw.set([pk1.length, pk2.length], 48);
    raw.set(new TextEncoder().encode(pk1 + pk2), 50);
    raw.set(bytes(keyHash, 32), raw.length - 608);
    raw.set(bytes(points, 576), raw.length - 576);
    return raw;
}
