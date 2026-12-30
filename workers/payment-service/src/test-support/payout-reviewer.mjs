// Synthetic issuer and discoverable passkey for the offline payment route tests.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const hash = value => createHash('sha256').update(value).digest();
const encode = value => Buffer.from(value).toString('base64url');
const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { x, y } = key.publicKey.export({ format: 'jwk' });
const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
const id = encode(randomBytes(32));
const origin = 'http://localhost:3000';
const client = '712-fixture.apps.googleusercontent.com';
const iss = 'https://accounts.google.com';
export const reviewerConfig = {
    GOOGLE_CLIENT_ID: client, CARD_PAYOUTS_ENABLED: 'true', CARD_PAYOUT_REVIEWER_ID: 'd'.repeat(64),
    PAYOUT_GOOGLE_SUBJECT_HASH: hash('youtick-relayer-identity|' + iss + '|reviewer').toString('hex'),
    PAYOUT_REVIEW_ORIGIN: origin, PAYOUT_PASSKEY_ID_HASH: hash(JSON.stringify(['passkey', id])).toString('hex'),
    PAYOUT_PASSKEY_PUBLIC_KEY: encode(cose),
};
export function jwks() {
    return Response.json({ keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'review-test', use: 'sig', alg: 'RS256' }] });
}

export function reviewerProof(challenge, now, subject = 'reviewer') {
    const iat = Math.floor(now / 1000);
    const token = encode(JSON.stringify({ alg: 'RS256', kid: 'review-test' })) + '.' +
        encode(JSON.stringify({ iss, aud: client, nonce: challenge, sub: subject, iat, exp: iat + 120 }));
    const json = JSON.stringify({ type: 'webauthn.get', origin, challenge });
    const data = Buffer.concat([hash('localhost'), Buffer.from([5, 0, 0, 0, 0])]);
    return {
        id_token: token + '.' + encode(sign('RSA-SHA256', Buffer.from(token), issuer.privateKey)),
        credential: { type: 'public-key', id, rawId: id, clientExtensionResults: {}, response: {
            clientDataJSON: encode(json), authenticatorData: encode(data), userHandle: encode(hash('test-handle')),
            signature: encode(sign('sha256', Buffer.concat([data, hash(json)]), key.privateKey)),
        } },
    };
}
