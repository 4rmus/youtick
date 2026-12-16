import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const web = fileURLToPath(new URL('../', import.meta.url));
const brave = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';

export function launchBrowser() {
    if (existsSync(brave)) return chromium.launch({ executablePath: brave });
    return chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' });
}

export async function appStyles() {
    const compiler = await compile(await readFile(new URL('../app/globals.css', import.meta.url), 'utf8'), {
        base: web, onDependency() {},
    });
    return compiler.build(new Scanner({ sources: [{ base: web, pattern: 'components/**/*.tsx', negated: false }] }).scan());
}
