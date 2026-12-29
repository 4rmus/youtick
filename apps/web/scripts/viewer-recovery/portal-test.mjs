// LOCAL_TEST. Two HTTPS origins intercepted in Chromium. Only a disposable
// public Market record survives the first browser context.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { launchBrowser } from '../test-browser.mjs';

const bundle = await build({
    entryPoints:[fileURLToPath(new URL('portal-fixture.mjs',import.meta.url))],
    alias:{ util:createRequire(import.meta.url).resolve('next/dist/compiled/util') },
    define:{ global:'globalThis', __dirname:'"/"', 'process.env':'{}' },
    write:false, bundle:true, platform:'browser', tsconfig:fileURLToPath(new URL('../../tsconfig.json',import.meta.url)),
});
const browser = await launchBrowser();
try {
    for (const [width, lang] of [[390,'tr'],[1280,'en']]) {
        let ticket;
        for (const action of ['enroll','recover']) {
            const context = await browser.newContext({viewport:{width,height:780},serviceWorkers:'block'});
            await context.route('**/*', route => {
                const url = new URL(route.request().url());
                if (!['https://viewer.example.test','https://secure.example.test'].includes(url.origin)) return route.abort();
                if (url.pathname === '/bundle.js') return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text});
                if (!route.request().isNavigationRequest()) return route.abort();
                return route.fulfill({contentType:'text/html',body:
                    '<!doctype html><html lang="'+lang+'"><meta name="viewport" content="width=device-width"><div id="app"></div><script>window.ticket='+
                    JSON.stringify(ticket??null)+'</script><script src="/bundle.js"></script></html>'});
            });
            const page=await context.newPage();
            await page.goto('https://viewer.example.test/');
            const button=page.getByRole('button');
            await button.waitFor({timeout:8000});
            await button.focus();
            await page.keyboard.press('Enter');
            await page.waitForFunction(()=>!!window.finished,null,{timeout:12000});
            assert.equal(await page.evaluate(()=>window.finished),action);
            if (action==='enroll') ticket=await page.evaluate(()=>window.ticket);
            await context.close();
        }
        console.log('LOCAL_TEST viewer portal passed',width,lang);
    }
} finally { await browser.close(); }
