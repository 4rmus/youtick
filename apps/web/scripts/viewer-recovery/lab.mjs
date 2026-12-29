import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export function pinnedLab(directory) {
    const lab = realpathSync(directory);
    const git = (...args) => execFileSync('git', args, { cwd: lab, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (git('rev-parse', 'HEAD^{tree}') !== '6de19b45d5c36f7956ab8aed4e1bcc738c6cbebd') throw new Error('unexpected_lab');
    git('diff', '--quiet', 'HEAD', '--', 'src', 'tests', 'studio', 'proof', 'wasm', 'vm', 'package-lock.json');
    if (createHash('sha256').update(readFileSync(join(lab, 'out/bls.wasm'))).digest('hex')
        !== 'd08c2865b6805737a1f76012b1c19b458cf773e842b217d13dd5b96e7e220f25') throw new Error('unexpected_wasm');
    return lab;
}
