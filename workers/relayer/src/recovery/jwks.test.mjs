import { generateKeyPairSync } from 'node:crypto';
import { it, expect } from 'vitest';
import { fingerprint, observe, parseSnapshot, quorum, voterPins } from './jwks';
import { hex } from './salt-store';

const keys = await Promise.all([0, 1, 2].map(() => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])));
const pins = await Promise.all(keys.map(async key => hex(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey)))));
const jwk = id => ({ ...generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' }),
    alg: 'RS256', use: 'sig', kid: id.repeat(40) });
const a = jwk('a'), b = jwk('b');
const now = 1800000000;
const vote = (i, list) => observe(keys[i].privateKey, now, async () => Response.json({ keys: list }));

it('requires agreement on every key, keeps overlap, retires old keys and expires stale snapshots', async () => {
    const packet = await quorum(pins, await Promise.all([vote(0, [a, b]), vote(1, [b]), vote(2, [b, a])]), now);
    expect(packet.length).toBe(395);
    expect(packet[265]).toBe(0);
    expect(packet[330]).toBe(2);
    const set = packet.slice(0, 265);
    expect(parseSnapshot(set, now + 599).hashes).toEqual((await Promise.all([a,b].map(k=>fingerprint(k.kid,k.n)))).sort());
    expect(() => parseSnapshot(set, now + 600)).toThrow();
    expect(() => parseSnapshot(set, now - 1)).toThrow();
    const next = await quorum(pins, [null, await vote(1, [b]), await vote(2, [b])], now);
    expect(parseSnapshot(next.slice(0,265),now).hashes).toEqual([await fingerprint(b.kid,b.n)]);
});

it('rejects duplicates, substitutions, stale votes, mixed observations and malformed RSA profiles', async () => {
    const first = await vote(0, [a]);
    const second = await vote(1, [a]);
    expect(() => voterPins([pins[0],pins[0],pins[2]])).toThrow();
    await expect(quorum(pins,[first,first,null],now)).rejects.toThrow();
    await expect(quorum(pins,[first,second,null],now+300)).rejects.toThrow();
    await expect(quorum(pins,[first,await vote(1,[b]),null],now)).rejects.toThrow();
    await expect(quorum(pins,[first,{...second,signature:'00'.repeat(64)},null],now)).rejects.toThrow();
    for(const list of [[],[a,a],[{...a,n:'A'.repeat(342)}],[{...a,e:'Aw'}],[{...a,alg:'none'}]]) {
        await expect(vote(0,list)).rejects.toThrow();
    }
});

it('automatically publishes once per period even if one independent observer is unavailable', async () => {
    const { refresh } = await import('./publisher');
    const observers = ['https://first.example','https://second.example','https://third.example'];
    const profile = { voters:pins, observers };
    const votes = [await vote(0,[a]), null, await vote(2,[a])];
    const fetcher = async (url, options) => {
        expect(options.redirect).toBe('error');
        const v = votes[observers.indexOf(new URL(url).origin)];
        if (!v) throw Error('offline');
        return Response.json(v);
    };
    let state = new Uint8Array(265), writes=0;
    const read = async () => state;
    const publish = async packet => { state=packet.slice(0,265); writes++; };
    expect(await refresh(profile,now,publish,fetcher,read)).toBe(true);
    expect(await refresh(profile,now+5,publish,fetcher,read)).toBe(false);
    await expect(refresh(profile,now+300,publish,fetcher,read)).rejects.toThrow();
    expect(writes).toBe(1);
});
