// Run in the detached f0a73bf checkout, never in the current media-account source.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = 'f0a73bf3de969e0524c1d98fb0c30c3312b6f4ce';
if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== base) throw Error('wrong_source');
const dir = 'workers/livepeer-bridge';
const entry = dir + '/src/index.ts';
const anchor = '    private async advanceAlarm(): Promise<void> {';
const source = readFileSync(entry, 'utf8');
if (source.split(anchor).length !== 2) throw Error('unexpected_alarm');
copyFileSync(new URL('./retire.mjs', import.meta.url), dir + '/src/retire.mjs');
const expires = Date.now() + 30 * 60_000;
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

const { sanitizeBridgeConfig } = await import(pathToFileURL(resolve('scripts/v2-testnet-bridge-release.mjs')));
const config = sanitizeBridgeConfig(readFileSync(dir + '/wrangler.toml', 'utf8'), {
    d1Id: '66b1c905-e8a8-421e-9614-ed965f6f905f',
});
// Inherit the deployed variables and secrets. Versions must not restore the removed cron.
const packet = config.replace('name = "youtick-livepeer-bridge"', 'name = "youtick-livepeer-bridge-v2-testnet"')
    .replace('main = "index.js"', 'main = "bundle/index.js"')
    .replace(/\[vars\][\s\S]*?\[version_metadata\]/, '[version_metadata]')
    .replace(/\[triggers\]\ncrons = .*\n/, '');
if (/\[vars\]|triggers|crons|queues|routes/.test(packet)) throw Error('unexpected_config');
writeFileSync('legacy.toml', 'keep_vars = true\n' + packet, { flag: 'wx' });
