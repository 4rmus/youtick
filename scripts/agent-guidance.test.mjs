import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { posix } from 'node:path';
import test from 'node:test';

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const skills = tracked.filter(path => /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(path));
const guidance = [
    'AGENTS.md', '.agents/skills/SOURCES.md', ...skills,
    ...tracked.filter(path => /^\.claude\/(agents|rules)\/.+\.md$/.test(path)),
];

test('Codex and Claude share the skills routed from AGENTS.md', () => {
    assert.equal(readlinkSync('.claude/skills'), '../.agents/skills');
    const root = readFileSync('AGENTS.md', 'utf8');
    assert.ok(skills.length > 0);
    for (const path of skills) {
        const name = posix.basename(posix.dirname(path));
        const source = readFileSync(path, 'utf8');
        assert.equal(source.match(/^name: (.+)$/m)?.[1], name, path);
        assert.match(source, /^description: \S.+$/m, path);
        assert.ok(root.includes(`[${name}](${path})`), `Missing route for ${name}`);
    }
});

test('the contract reviewer has read-only tools and both review skills available', () => {
    const reviewer = readFileSync('.claude/agents/contract-reviewer.md', 'utf8');
    const header = reviewer.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(header, 'Missing reviewer frontmatter');
    const tools = header[1].match(/^tools: (.+)$/m)?.[1].split(',').map(tool => tool.trim());
    assert.deepEqual(tools?.sort(), ['Glob', 'Grep', 'Read']);
    const list = header[1].match(/^skills:((?:\r?\n +- [\w-]+)+)/m);
    assert.ok(list, 'Missing reviewer skills');
    const names = list[1].trim().split(/\r?\n/).map(line => line.trim().slice(2));
    assert.deepEqual(names.sort(), ['near-contract-audit', 'youtick-contract-review']);
    for (const name of names) assert.ok(skills.includes(`.agents/skills/${name}/SKILL.md`), name);
});

test('agent links and repository paths resolve in the checkout', () => {
    const missing = [];
    for (const file of guidance) {
        const lines = readFileSync(file, 'utf8').split('\n');
        for (const [index, line] of lines.entries()) {
            const check = path => {
                const prefix = path.replace(/\/$/, '') + '/';
                if (!existsSync(path) || !tracked.some(item => item === path || item.startsWith(prefix))) {
                    missing.push(`${file}:${index + 1} → ${path}`);
                }
            };
            for (const [, link] of line.matchAll(/\]\(((?:[^\s()]|\([^()]*\))+)\)/g)) {
                if (!/^(?:https?:|mailto:|#)/.test(link)) check(posix.join(posix.dirname(file), link.split('#')[0]));
            }
            for (const [, path] of line.matchAll(/`((?:apps|contracts|workers|protocol|read-model|scripts|docs|\.github|\.agents|\.claude)\/[\w./()-]+)`/g)) {
                check(path);
            }
        }
    }
    assert.deepEqual(missing, []);
});

test('retained upstream skill files match the pinned checksums', () => {
    const { files } = JSON.parse(readFileSync('.agents/skills/upstream-lock.json', 'utf8'));
    for (const [skill, entries] of Object.entries(files)) {
        for (const [source, digest] of Object.entries(entries)) {
            const path = `.agents/skills/${skill}/${source === 'SKILL.md' ? 'UPSTREAM.md' : source}`;
            assert.ok(tracked.includes(path), path);
            assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), digest, path);
        }
    }
});
