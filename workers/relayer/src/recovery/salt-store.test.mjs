import { timingSafeEqual } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { accountId, isEnvelope, openSalt } from './salt-store';
import { saltBindings } from '../../recovery/local-salt.mjs';

// Use Node's native equivalent of the workerd extension in storage fault tests.
beforeAll(() => Object.defineProperty(crypto.subtle, 'timingSafeEqual', { configurable: true, value: timingSafeEqual }));
afterAll(() => { delete crypto.subtle.timingSafeEqual; });

function fixture() {
    const keys = saltBindings();
    const local = new Map(), copies = new Map();
    const db = {
        async get(name) { return local.get(name); },
        async put(fields) { for (const [name, value] of Object.entries(fields)) local.set(name, structuredClone(value)); },
    };
    const archive = {
        async read(id) { return copies.get(id) ?? null; },
        async create(id, envelope) {
            if (!copies.has(id)) copies.set(id, structuredClone(envelope));
            return copies.get(id);
        },
    };
    const id = 'a'.repeat(64);
    const run = (action = 'recover') => openSalt(db, archive, keys, id, action);
    return { keys, db, local, archive, copies, id, run };
}

it('binds lookups to the caller scope, subject and pinned index key', async () => {
    const { keys } = fixture();
    const first = await accountId(keys, 'one', 'a');
    expect(first === await accountId(keys, 'one', 'a')).toBe(true);
    expect(first !== await accountId(keys, 'one', 'b')).toBe(true);
    expect(first !== await accountId(keys, 'two', 'a')).toBe(true);
    await expect(accountId({ ...keys, SALT_INDEX_KEY: '0'.repeat(64) }, 'one', 'a')).rejects.toThrow();
    await expect(accountId({ ...keys, SALT_BACKUP_KEY: keys.SALT_PRIMARY_KEY }, 'one', 'a')).rejects.toThrow();
});

it('repairs either missing encrypted copy and refuses a silent reset after loss of both', async () => {
    const { run, local, copies, id } = fixture();
    await expect(run()).rejects.toThrow('salt_missing');
    expect(local.size + copies.size).toBe(0);
    const first = await run('enroll');
    expect(first.byteLength).toBe(32);
    expect([...local.keys()].sort()).toEqual(['primary', 'registered']);
    expect(isEnvelope(local.get('primary')) && isEnvelope(copies.get(id))).toBe(true);
    expect(local.get('primary').body !== copies.get(id).body).toBe(true);
    local.delete('primary');
    expect(timingSafeEqual(await run(), first)).toBe(true);
    expect(local.has('primary')).toBe(true);
    copies.clear();
    expect(timingSafeEqual(await run(), first)).toBe(true);
    expect(copies.has(id)).toBe(true);
    local.delete('primary');
    copies.clear();
    for (const action of ['enroll', 'recover']) await expect(run(action)).rejects.toThrow('salt_missing');
    expect(local.has('primary') || copies.has(id)).toBe(false);
});

it('fails closed on swapped accounts, wrong wrapping keys, invalid tags and divergent valid copies', async () => {
    const { keys, db, archive, copies, id, run } = fixture();
    await run('enroll');
    const other = 'b'.repeat(64);
    await openSalt(fixture().db, archive, keys, other, 'enroll');
    const original = copies.get(id);
    copies.set(id, copies.get(other));
    await expect(run()).rejects.toThrow();
    copies.set(id, { ...original, body: '0'.repeat(96) });
    await expect(run('enroll')).rejects.toThrow();
    copies.set(id, original);
    await expect(openSalt(db, archive, { ...keys, SALT_PRIMARY_KEY: '0'.repeat(64) }, id, 'recover')).rejects.toThrow();
    const fork = fixture();
    await openSalt(fork.db, fork.archive, keys, id, 'enroll');
    copies.set(id, fork.copies.get(id));
    await expect(run()).rejects.toThrow('salt_conflict');
});

it.each([false, true])('preserves a partial enrollment when backup acceptance is ambiguous (%s)', async accepted => {
    const { run, local, archive } = fixture();
    const create = archive.create;
    archive.create = async (...args) => {
        if (accepted) await create(...args);
        throw new Error('connection lost');
    };
    await expect(run('enroll')).rejects.toThrow('connection lost');
    const primary = local.get('primary');
    expect(isEnvelope(primary)).toBe(true);
    archive.create = create;
    const first = await run('enroll');
    expect(local.get('primary') === primary && timingSafeEqual(await run(), first)).toBe(true);
});
