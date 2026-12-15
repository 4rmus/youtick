// Run in the detached f0a73bf checkout, never in the current media-account source.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = 'f0a73bf3de969e0524c1d98fb0c30c3312b6f4ce';
if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== base) throw Error('wrong_source');
const dir = 'workers/livepeer-bridge';
const entry = dir + '/src/index.ts';
let source = readFileSync(entry, 'utf8');
const expires = Date.now() + 30 * 60_000;
const closing = process.argv[2] === 'close';
if (closing) {
    // Keep the existing authenticated GET available during the post-close check only.
    const gate = `url.pathname === '/v1/operations/admission-status') {
            if (env.LIVEPEER_BRIDGE_ENABLED !== 'true'`;
    if (source.split(gate).length !== 2) throw Error('unexpected_admission_gate');
    source = source.replace(gate, gate + ' && Date.now() >= ' + expires);
}
if (closing || process.argv[2] === 'inspect') {
    const call = 'readOperatorOutboxStatus(this.state)';
    const signature = 'readOperatorOutboxStatus(state: DurableObjectState)';
    const summary = '...summarizeOperatorOutbox(stored, Boolean(scan), Date.now()),';
    if ([call, signature, summary].some(part => source.split(part).length !== 2)) throw Error('unexpected_outbox');
    copyFileSync(new URL('./inspect.mjs', import.meta.url), dir + '/src/inspect.mjs');
    writeFileSync(entry, "import { inspectException } from './inspect.mjs';\n" + source
        .replace(call, 'readOperatorOutboxStatus(this.state, this.env)')
        .replace(signature, 'readOperatorOutboxStatus(state: DurableObjectState, env: Env)')
        .replace(summary, `${summary}
        inspection: Date.now() < ${expires} ? {
            version: env.CF_VERSION_METADATA.id,
            ...await inspectException(stored, validOperatorOutboxRecord, parseMarkWatchedInput,
                (id: string) => finalTicketStatus(env, id)),
        } : undefined,`));
} else if (process.argv[2] === 'clean') {
    const anchor = '    private async advanceAlarm(): Promise<void> {';
    if (source.split(anchor).length !== 2) throw Error('unexpected_alarm');
    copyFileSync(new URL('./retire.mjs', import.meta.url), dir + '/src/retire.mjs');
    const hook = 'if (await retireStudioJob(this.state, this.env, readFinalPublicationById, ' + expires + ')) return;';
    const route = "        if (request.method === 'GET' && url.pathname === '/v1/operations/operator-outbox-status') {";
    const object = '    async fetch(request: Request): Promise<Response> {';
    if (source.split(route).length !== 2 || source.split(object).length !== 2) throw Error('unexpected_router');
    writeFileSync(entry, "import { retireStudioJob, studioStatus, studioObjectStatus } from './retire.mjs';\n" + source
        .replace(anchor, anchor + '\n        ' + hook)
        .replace(route, `        if (request.method === 'GET' && url.pathname === '/v1/operations/studio-status' && Date.now() < ${expires}) {
                try {
                    await requireOperatorAuthorization(request, env);
                    return json(await studioStatus(env));
                } catch { return json({ error: 'status_unavailable' }, 403); }
            }
${route}`)
        .replace(object, `${object}
            if (request.method === 'GET' && request.url === 'https://object/internal/studio-status') {
                return json(await studioObjectStatus(this.state));
            }`));
} else throw Error('invalid_action');

const { sanitizeBridgeConfig, releaseVars } = await import(pathToFileURL(resolve('scripts/v2-testnet-bridge-release.mjs')));
const config = sanitizeBridgeConfig(readFileSync(dir + '/wrangler.toml', 'utf8'), {
    d1Id: '66b1c905-e8a8-421e-9614-ed965f6f905f',
});
// Inherit the deployed variables and secrets. Versions must not restore the removed cron.
const packet = config.replace('name = "youtick-livepeer-bridge"', 'name = "youtick-livepeer-bridge-v2-testnet"')
    .replace('main = "index.js"', 'main = "bundle/index.js"')
    .replace(/\[vars\][\s\S]*?\[version_metadata\]/, '[version_metadata]')
    .replace(/\[triggers\]\ncrons = .*\n/, '');
if (/\[vars\]|triggers|crons|queues|routes/.test(packet)) throw Error('unexpected_config');
const flags = closing ? '\n[vars]\n' + Object.entries(releaseVars('closed'))
    .map(([name, value]) => `${name} = "${value}"`).join('\n') : '';
writeFileSync('legacy.toml', 'keep_vars = true\n' + packet + flags, { flag: 'wx' });

if (closing) {
    const reader = await import(pathToFileURL(resolve('scripts/v2-testnet-release.mjs')));
    const vars = reader.releaseVars('read-model', 'closed');
    const config = reader.sanitizeWranglerConfig(readFileSync('read-model/wrangler.toml', 'utf8'), 'read-model', {
        d1Id: '66b1c905-e8a8-421e-9614-ed965f6f905f',
    }).replace('name = "youtick-market-read-model-testnet"', 'name = "youtick-market-read-model-v2-testnet"')
        .replace('main = "index.js"', 'main = "read-model/worker.mjs"')
        .replace(/\[triggers\]\ncrons = .*\n/, '[version_metadata]\nbinding = "CF_VERSION_METADATA"\n')
        .replace(/\[vars\][\s\S]*?\[\[d1_databases\]\]/, '[vars]\n'
            + Object.entries(vars).map(([k, v]) => `${k} = "${v}"`).join('\n') + '\n\n[[d1_databases]]');
    if (/triggers|crons|queues|routes|= "true"/.test(config) || !config.includes('name = "youtick-market-read-model-v2-testnet"')) {
        throw Error('unexpected_reader_config');
    }
    writeFileSync('reader.toml', config, { flag: 'wx' });
}
