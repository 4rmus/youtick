import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import test from 'node:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { restoreRoot, rewrapRoot, sealRoot } from './managed-backup.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const context = root => ({
    network: 'testnet', market: 'market.testnet', issuer: 'https://login.testnet.fast-auth.com/',
    clientId: 'local-test', fingerprint: hash(root),
});

// Independent deployment fixture, browser KDF and public ticket ID at index 3.
function ticketId(root, scope, account, generation = 1) {
    const identity = account ? hash('youtick.direct.v1|' + account)
        : hash('youtick-relayer-identity|' + scope.issuer + '|fixture-viewer');
    const message = JSON.stringify(['youtick.private.ticket.v' + generation, scope.network, scope.market, identity]);
    const material = createHmac('sha256', root).update(message).digest();
    const master = hkdfSync('sha256', material, 'youtick.market-v2.root.v1', 'youtick.market-v2.ticket-root', 32);
    const info = Buffer.concat([Buffer.from('youtick.market-v2.ticket.v1'), Buffer.from([0, 0, 0, 3])]);
    const seed = hkdfSync('sha256', master, '', info, 32);
    return hash(ed25519.getPublicKey(new Uint8Array(seed)));
}

test('restores a pre-existing card after losing the original root and rotating backup custody', async () => {
    const root = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
    const scope = context(root);
    const first = randomBytes(32), next = randomBytes(32);
    const backup = JSON.parse(JSON.stringify(await sealRoot(root, first, scope)));
    assert.ok(!JSON.stringify(backup).includes(root.toString('hex')));
    assert.ok(!JSON.stringify(backup).includes(first.toString('hex')));
    assert.notEqual((await sealRoot(root, first, scope)).iv, backup.iv);
    root.fill(0);
    const rotated = await rewrapRoot(backup, first, next, scope);
    await assert.rejects(restoreRoot(rotated, first, scope));
    for (const [envelope, key] of [[backup, first], [rotated, next]]) {
        const restored = await restoreRoot(envelope, key, scope);
        assert.equal(ticketId(restored, scope), 'c30a1f67d0fba2e430905b960c690c0498f346a6e65eef98b03606c120b1d165');
        restored.fill(0);
    }
});

test('recovers direct Google and passkey card generations only with the saved account and correct purpose', async () => {
    const account = hash('opaque-account');
    for (const generation of [1, 2]) {
        const root = randomBytes(32), key = randomBytes(32);
        const card = { ...context(root), purpose: 'direct-card-v' + generation, issuer: 'https://accounts.google.com',
            clientId: '123-fixture.apps.googleusercontent.com' };
        const original = ticketId(root, card, account, generation);
        const backup = await sealRoot(root, key, card);
        root.fill(0);
        for (const purpose of ['google-studio', generation === 1 ? 'direct-card-v2' : 'direct-card-v1']) {
            await assert.rejects(restoreRoot(backup, key, { ...card, purpose }));
        }
        const restored = await restoreRoot(backup, key, card);
        try {
            assert.equal(ticketId(restored, card, account, generation), original);
            assert.notEqual(ticketId(restored, card, hash('different'), generation), original);
        } finally { restored.fill(0); }
    }
});

test('restores the same Google Studio authority after rewrapping and rejects a card backup', async () => {
    const root = randomBytes(32), previous = randomBytes(32), next = randomBytes(32);
    const card = context(root);
    const studio = { ...card, purpose: 'google-studio', issuer: 'https://accounts.google.com',
        clientId: '123-fixture.apps.googleusercontent.com' };
    const scope = JSON.stringify(['youtick.google.studio.v1', studio.network, studio.market, hash('account'), hash('creator')]);
    const authority = secret => ed25519.getPublicKey(createHmac('sha256', secret).update(scope).digest());
    const enrolled = authority(root);
    const backup = await sealRoot(root, previous, studio);
    const cardBackup = await sealRoot(root, previous, card);
    for (const change of [{ purpose: undefined }, { purpose: 'unknown' }, { network: 'mainnet' },
        { market: 'market.near' }, { issuer: 'https://other.invalid' }, { clientId: 'not-google' }]) {
        await assert.rejects(sealRoot(root, previous, { ...studio, ...change }));
    }
    root.fill(0);
    await assert.rejects(restoreRoot(cardBackup, previous, studio));
    await assert.rejects(restoreRoot(backup, previous, card));
    await assert.rejects(restoreRoot(backup, previous, { ...studio, purpose: 'direct-card-v1' }));
    await assert.rejects(restoreRoot(backup, previous, { ...studio, clientId: '456-other.apps.googleusercontent.com' }));
    const rotated = await rewrapRoot(backup, previous, next, studio);
    await assert.rejects(restoreRoot(rotated, previous, studio));
    const restored = await restoreRoot(rotated, next, studio);
    try { assert.deepEqual(authority(restored), enrolled); }
    finally { restored.fill(0); }
});

test('rejects tampering, incompatible versions, wrong scope and wrong wrapping keys', async () => {
    const root = randomBytes(32), key = randomBytes(32), scope = context(root);
    const envelope = await sealRoot(root, key, scope);
    const flip = text => (text[0] === '0' ? '1' : '0') + text.slice(1);
    for (const change of [{ version: 2 }, { iv: flip(envelope.iv) }, { body: flip(envelope.body) },
        { body: envelope.body.slice(2) }, { extra: true }]) {
        await assert.rejects(restoreRoot({ ...envelope, ...change }, key, scope));
    }
    for (const change of [{ network: 'mainnet' }, { market: 'other.testnet' }, { issuer: 'https://other.invalid/' },
        { clientId: 'other' }, { fingerprint: hash(randomBytes(32)) }]) {
        await assert.rejects(restoreRoot(envelope, key, { ...scope, ...change }));
    }
    await assert.rejects(restoreRoot(envelope, randomBytes(32), scope));
    await assert.rejects(rewrapRoot(envelope, key, Buffer.from(key), scope));
    await assert.rejects(rewrapRoot(envelope, key, root, scope));
});

test('refuses unpinned or invalid roots and accidental key reuse', async () => {
    const root = randomBytes(32), scope = context(root);
    await assert.rejects(sealRoot(randomBytes(32), randomBytes(32), scope));
    await assert.rejects(sealRoot(root, root, scope));
    await assert.rejects(sealRoot(root, Buffer.from(scope.fingerprint, 'hex'), scope));
    await assert.rejects(sealRoot(root, randomBytes(31), scope));
    await assert.rejects(sealRoot(root, Buffer.alloc(32), scope));
    await assert.rejects(sealRoot(Buffer.alloc(32), randomBytes(32), context(Buffer.alloc(32))));
    for (const field of Object.keys(scope)) {
        await assert.rejects(sealRoot(root, randomBytes(32), { ...scope, [field]: undefined }));
    }
});

test('uses one deployment record and one replacement key throughout rewrapping', async () => {
    const root = randomBytes(32), previous = randomBytes(32), next = randomBytes(32);
    const scope = context(root), copy = Buffer.from(next);
    const envelope = await sealRoot(root, previous, scope);
    const pending = rewrapRoot(envelope, previous, next, scope);
    scope.market = 'other.testnet';
    next.fill(0);
    const restored = await restoreRoot(await pending, copy, context(root));
    assert.ok(restored.equals(root));
    restored.fill(0);
});
