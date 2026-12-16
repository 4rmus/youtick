import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { it } from 'vitest';

it('plays local HLS, seeks, changes speed and resumes after an error on a narrow screen', async () => {
    await promisify(execFile)(process.execPath, ['scripts/player-browser-check.mjs', '--fixture'], { timeout: 45_000 });
}, 50_000);
