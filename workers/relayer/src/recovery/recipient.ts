import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { baseDecode, baseEncode } from 'near-api-js';

// Both compressed points must use the same ephemeral scalar. Reject
// malformed, noncanonical, infinity and mismatched points before submission.
export function checkRecipient(pk1: string, pk2: string) {
    const a = bls.G1.Point.fromBytes(baseDecode(pk1.slice(11)));
    const b = bls.G2.Point.fromBytes(baseDecode(pk2.slice(11)));
    a.assertValidity();
    b.assertValidity();
    if (a.is0() || b.is0() || pk1 !== 'bls12381g1:' + baseEncode(a.toBytes(true))
        || pk2 !== 'bls12381g2:' + baseEncode(b.toBytes(true))
        || !bls.fields.Fp12.eql(bls.pairing(a, bls.G2.Point.BASE), bls.pairing(bls.G1.Point.BASE, b))) {
        throw new Error('invalid_viewer_recipient');
    }
}
