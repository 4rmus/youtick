// Synthetic, disposable browser profiles. Only aggregate timings leave the test.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { proofPool } from './proof-pool.mjs';

const need = value => { if (!value) throw new Error('cohort_failed'); };
const clock = () => performance.now();
const report = values => process.stderr.write('COHORT ' + JSON.stringify(values) + '\n');
const denied = async (action, reason) => {
    try { await action(); } catch (error) { if (error.message === reason) return; }
    throw new Error('unexpected_decision');
};
function distribution(values) {
    const ordered = values.slice().sort((a, b) => a - b);
    const percentile = p => Math.round(ordered[Math.ceil(ordered.length * p) - 1]);
    return { p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}
function summary(stats, elapsed) {
    const span = Math.max(...stats.map(s => s.proved)) - Math.min(...stats.map(s => s.started));
    const peak = Math.max(...stats.map(s => stats.filter(t => t.started <= s.started && t.proved > s.started).length));
    return { count: stats.length, elapsedMs: Math.round(elapsed), proofSpanMs: Math.round(span),
        peak, proofMs: distribution(stats.map(s => s.proved - s.started)),
        verifyAndCkdMs: distribution(stats.map(s => s.finished - s.proved)) };
}
async function limited(items, width, task) {
    let cursor = 0;
    await Promise.all(Array.from({ length: width }, async (_, slot) => {
        while (cursor < items.length) await task(items[cursor++], slot);
    }));
}
function snapshot({ tickets, publication, reserve }, index) {
    return { ticket: tickets[index], publication, reserve };
}
async function play(authorize, app, state) {
    const body = await app.evaluate(id => window.playbackRequest(id), state.ticket.ticket_id);
    return authorize(state, body);
}

export async function runCohort(users, { load, login, authenticate, challenge, origin, independentRecovery,
    freshDevice, authorize, checkLink, decideTicketPlayback, send, receive }) {
    need(users === 4 || users === 100);
    const size = Math.min(10, users);
    const people = Array.from({ length: users }, (_, i) => ({
        subject: String(100000000000000000000n + BigInt(i)), reference: (i + 1).toString(16).padStart(64, '0'),
    }));
    const sample = randomBytes(32).toString('base64url');
    const pool = await proofPool(load, authenticate(login(sample, people[0].subject), sample), 2);
    const { root, stats } = pool;
    report({ stage: 'setup', ...pool.setup });
    let phase = 'enroll';
    try {
        const timings = [[], [], []];
        const samples = [[], [], []];
        const enrolled = clock();
        for (let start = 0; start < users; start += size) {
            const group = people.slice(start, start + size);
            const width = users === 4 ? 2 : 1 + (start / size) % 2;
            const before = clock();
            await limited(group, width, async (person, slot) => {
                const { context, client, device } = await freshDevice();
                await client.exposeFunction('enrollment', keys => {
                    const nonce = challenge(keys);
                    return pool.issue(slot, authenticate(login(nonce, person.subject), nonce), keys, false);
                });
                person.order = await client.evaluate(args => window.enroll(args), { root, device, reference: person.reference });
                await context.close();
                person.original = device.sessionPublicKey;
            });
            const duration = clock() - before;
            timings[width].push(duration);
            send(group.map(person => person.order));
            const issued = await receive('issued');
            for (const [i, person] of group.entries()) {
                person.state = snapshot(issued, i);
                const { ticket } = person.state;
                need(ticket.status === 'purchased' && ticket.ticket_id === person.order.ticket_id
                    && ticket.ticket_public_key === person.order.ticket_public_key
                    && ticket.devices.length === 1 && ticket.devices[0].session_public_key === person.original
                    && ticket.card.payment_reference_hmac === person.reference
                    && ticket.card.gross_minor === '500' && ticket.card.currency === 'USD');
                delete person.order;
            }
            need(stats.length === start + size);
            samples[width].push(...stats.slice(start));
            report({ stage: phase, width, done: stats.length, ...summary(stats.slice(start), duration) });
        }
        need(new Set(people.map(p => p.state.ticket.ticket_id)).size === users);
        const total = values => values.reduce((a, b) => a + b, 0);
        const width = users === 4 || total(timings[2]) < total(timings[1]) ? 2 : 1;
        const proofTimes = rows => distribution(rows.map(s => s.proved - s.started));
        report({ stage: 'issued', elapsedMs: Math.round(clock() - enrolled), recoveryWidth: width,
            singleProofMs: samples[1].length ? proofTimes(samples[1]) : null, dualProofMs: proofTimes(samples[2]) });

        // Queue all recovery intents at once. Start consent and the login clock only on admission.
        const queued = clock();
        for (let start = 0; start < users; start += size) {
            const group = people.slice(start, start + size);
            const other = person => group[(group.indexOf(person) + 1) % size];
            phase = 'recover';
            const before = clock();
            await limited(group, width, async (person, slot) => {
                person.wait = clock() - queued;
                const { context, app, client, device } = await freshDevice();
                need(device.sessionPublicKey !== person.original);
                const { state } = person;
                const owner = state.ticket.ticket_public_key.slice(8);
                let nonce, wrong = false;
                const service = independentRecovery({ origin, authenticate, prove: async (identity, keys) => {
                    if (identity.hidden.sub !== person.subject) {
                        need(identity.hidden.sub === other(person).subject);
                        wrong = true;
                        throw new Error('wrong_account');
                    }
                    return { reply: await pool.issue(slot, identity, keys, true), owner };
                } });
                await client.exposeFunction('begin', data => {
                    nonce = challenge(data);
                    return service('/begin', data);
                });
                await client.exposeFunction('proveDevice', text => app.evaluate(value => window.proveDevice(value), text));
                await client.exposeFunction('authenticate', data => service('/login', {
                    ...data, token: login(nonce, wrong ? person.subject : other(person).subject),
                }));
                await client.exposeFunction('finish', async data => {
                    const result = await service('/finish', data);
                    await denied(() => service('/finish', data), 'denied');
                    return result;
                });
                await client.exposeFunction('refresh', async () => {
                    // Each request is one line. Rust returns them in FIFO order.
                    send(state.ticket.ticket_id);
                    person.latest = snapshot(await receive('refresh'), 0);
                    need(isDeepStrictEqual(person.latest.ticket, state.ticket));
                    return person.latest;
                });
                const target = other(person).state;
                const recover = () => client.evaluate(args => window.recover(args), { root, device, snapshot: state, other: target });
                need(await recover().then(() => false, error => wrong && error.message.includes('wrong_account')));
                const link = await recover();
                await client.close();
                await checkLink(person.latest, link, device);
                await denied(() => checkLink(target, { ...link, ticket_id: target.ticket.ticket_id }, device), 'device_invalid');
                Object.assign(person, { link, device, context, app });
            });
            const duration = clock() - before;
            phase = 'link';
            // The local Bridge mock has a single mutable RPC adapter. Drive it serially.
            for (const p of group) need(await play(authorize, p.app, p.latest) === 'playback_denied');
            send(group.map(p => p.link));
            const linked = await receive('linked');
            for (const [i, p] of group.entries()) {
                const state = snapshot(linked, i);
                need(state.ticket.devices.length === 2 && state.ticket.ticket_id === p.link.ticket_id
                    && [p.original, p.device.sessionPublicKey].every(key =>
                        state.ticket.devices.some(d => d.session_public_key === key)));
                need(await play(authorize, p.app, state) === 'playback_pending');
            }
            phase = 'watch';
            send('watch');
            const watched = await receive('watched');
            for (const [i, p] of group.entries()) {
                p.watched = snapshot(watched, i);
                need(p.watched.ticket.status === 'watched' && p.watched.ticket.ticket_id === p.link.ticket_id);
                need(await play(authorize, p.app, p.watched) === 'play');
                p.firstPlay = clock() - queued;
                need(await play(authorize, p.app, p.watched) === 'play');
                need(await play(authorize, p.app, snapshot(watched, (i + 1) % size)) === 'playback_denied');
            }
            phase = 'void';
            send('play');
            const voided = await receive('voided');
            for (const [i, p] of group.entries()) {
                const state = snapshot(voided, i);
                need(state.ticket.status === 'voided' && state.ticket.devices.length === 0
                    && state.ticket.ticket_id === p.link.ticket_id);
                need(await play(authorize, p.app, state) === 'playback_denied');
                await p.context.close();
                delete p.app;
                delete p.context;
            }
            need(stats.length === users + start + size);
            report({ stage: 'recovered', width, done: start + size, batchMs: Math.round(clock() - before),
                ...summary(stats.slice(users + start), duration) });
        }
        phase = 'isolation';
        const keys = people.flatMap(p => [p.original, p.device.sessionPublicKey]);
        need(new Set(keys).size === 2 * users);
        let crossDenied = 0;
        for (const p of people) {
            const { ticket, publication } = p.watched;
            for (const candidate of people) {
                const decide = () => decideTicketPlayback(ticket, publication, {
                    ticket_id: ticket.ticket_id, session_public_key: candidate.device.sessionPublicKey,
                }, Date.now());
                if (candidate === p) need(decide().kind === 'play');
                else {
                    await denied(decide, 'playback_denied');
                    crossDenied++;
                }
            }
        }
        report({ stage: 'complete', users, proofs: stats.length, crossDenied,
            recoveryProofMs: proofTimes(stats.slice(users)),
            queueMs: distribution(people.map(p => p.wait)), firstPlayMs: distribution(people.map(p => p.firstPlay)),
            elapsedMs: Math.round(clock() - queued) });
        send('denied');
    } catch (error) {
        report({ stage: 'failed', phase, completedProofs: stats.length });
        throw error;
    } finally { pool.close(); }
}
