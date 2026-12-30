// Explicit smoke run against the process just created by start.mjs. No URLs or orders from inputs.
import { execFileSync } from 'node:child_process';
import { launchBrowser } from '../../apps/web/scripts/test-browser.mjs';
import { origin, market } from './runtime.mjs';

export async function journey(runtime) {
    const movie = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
        'testsrc2=size=640x360:rate=24:duration=9', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2',
        '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { maxBuffer: 4 * 1024 * 1024 });
    const browser = await launchBrowser();
    let phase = 'initial state';
    let external = 0;
    async function visit(path, actor, width = 1100) {
        const context = await browser.newContext({ locale: 'tr-TR', viewport: { width, height: 850 } });
        await context.route('**/*', route => {
            if (new URL(route.request().url()).origin === origin) return route.continue();
            external++;
            return route.abort();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(25_000);
        await page.goto(origin + path);
        await page.locator('[data-local-actor="' + actor + '"]').first().click();
        return page;
    }
    const view = async (method_name, args = {}) => {
        const answer = await runtime.query('query', { request_type: 'call_function', account_id: market.market, method_name,
            args_base64: Buffer.from(JSON.stringify(args)).toString('base64'), finality: 'final' });
        return JSON.parse(Buffer.from(answer.result).toString());
    };
    try {
        if (await view('get_publications_count') !== 0) throw new Error();
        phase = 'artist sign-in';
        const artist = await visit('/studio', 'artist');
        const confirm = page => page.locator('[data-local-payment="confirm"]').click();
        await artist.locator('input[type=file]').first().setInputFiles({ name: 'fixture.mp4', mimeType: 'video/mp4', buffer: movie });
        await artist.locator('#studio-title').fill('Yerel Test');
        await artist.locator('#studio-price').fill('5');
        phase = 'card upload';
        await artist.getByRole('button', { name: /Kartla öde/ }).first().click();
        await confirm(artist);
        await artist.getByRole('button', { name: /Yüklemeyi onayla/ }).first().click({ timeout: 50_000 });
        phase = 'publication';
        const link = artist.locator('a[href*="/tickets/buy?publication="]').first();
        await link.waitFor({ state: 'attached', timeout: 60_000 });
        const path = await link.getAttribute('href');
        if (!path?.startsWith('/tickets/buy?publication=') || await view('get_publications_count') !== 1) throw new Error();
        const publication_id = new URL(path, origin).searchParams.get('publication');
        const { creator_id } = await view('get_publication', { publication_id });
        const authorize = async (page, name) => {
            await page.getByRole('checkbox', { name }).check();
            await page.locator('[data-local-actor="artist"]').first().click();
            await page.getByText(/Google ile kurtarma açık/).first().waitFor();
        };
        phase = 'recovery enrollment';
        await authorize(artist, /Kurtarmayı bu Google hesabına/);
        const before = await view('get_studio_authority', { creator_id });
        phase = 'recovery on another device';
        const moved = await visit('/studio', 'artist', 360);
        await authorize(moved, /Bu tarayıcıya yayın yetkisi/);
        const after = await view('get_studio_authority', { creator_id });
        if (before.epoch !== 0 || after.epoch !== 1 || before.creator_public_key === after.creator_public_key
            || await view('resolve_studio_creator', { creator_public_key: before.creator_public_key }) !== null
            || await view('can_bind_creator_wallet', { creator_id }) !== false) throw new Error();
        console.log('Published a local clip and moved Studio. The old signer was retired.');
        phase = 'ticket checkout';
        const viewer = await visit(path, 'viewer');
        await viewer.getByRole('checkbox').first().check();
        await viewer.getByRole('button', { name: /Kartla ödemeye geç/ }).first().click();
        await confirm(viewer);
        await viewer.getByText('Biletin hazır', { exact: true }).waitFor({ timeout: 50_000 });
        phase = 'device link';
        const second = await visit('/tickets', 'viewer', 360);
        await second.getByRole('button', { name: /Bu cihazı bağla ve izle/ }).click();
        phase = 'first watch';
        await second.getByRole('button', { name: /^Oynat$/ }).first().click();
        await second.waitForFunction(() => document.querySelector('video')?.currentTime > 2);
        if (external || !runtime.status().healthy) throw new Error();
        console.log('Local ticket bought, linked on a second device and played for more than two seconds. No external requests.');
    } catch {
        throw new Error('Local check failed at ' + phase);
    } finally { await browser.close(); }
}
