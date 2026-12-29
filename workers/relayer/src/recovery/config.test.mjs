import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare';
import { expect, it } from 'vitest';
import { reviewedTestnetProfile } from './profile';

it('starts the configured isolated services with no live access, credentials or scheduled writes', async () => {
    expect(reviewedTestnetProfile()).toBeNull();
    let requests = 0;
    const workers = await Promise.all(['access','mpc','publisher','observer'].map(async name => {
        const url = new URL('../../recovery/' + name + '/wrangler.json',import.meta.url);
        const config = JSON.parse(readFileSync(url, 'utf8'));
        expect(config.workers_dev).toBe(false);
        expect(config.preview_urls).toBe(false);
        expect(config.observability.enabled).toBe(false);
        const built = await build({ entryPoints:[fileURLToPath(new URL(config.main,url))],
            bundle:true, write:false, format:'esm', platform:'browser',
            // Match Wrangler's Node built-in bridge for near-api-js CJS imports.
            banner:config.compatibility_flags ? { js:"import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);" } : {},
            external:['cloudflare:workers','node:*'], alias:{util:'node:util'} });
        return {
            name, modules:true, script:built.outputFiles[0].text,
            compatibilityDate:config.compatibility_date, compatibilityFlags:config.compatibility_flags,
            bindings:config.vars, durableObjects:Object.fromEntries((config.durable_objects?.bindings ?? [])
                .map(row=>[row.name,{className:row.class_name,useSQLite:true}])),
            outboundService:()=>{requests++;return new Response(null,{status:403});},
        };
    }));
    const mf = new Miniflare({ ...convertV4MiniflareOptions({ workers, cf:false, host:'127.0.0.1',port:0,
        log:new Log(LogLevel.ERROR) }), enableDevRegistry:false });
    try {
        await mf.ready;
        for (const { name } of workers) {
            const worker = await mf.getWorker(name);
            const response = await worker.fetch('https://viewer.invalid/' + (name==='observer'?'v1/google-keyset':'v1/viewer/exchange'));
            expect([403,404]).toContain(response.status);
            if (name==='publisher') await worker.scheduled({cron:'* * * * *'});
        }
        expect(requests).toBe(0);
    } finally { await mf.dispose(); }
});
