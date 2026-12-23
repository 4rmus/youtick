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
    ...tracked.filter(path => /^\.codex\/agents\/[^/]+\.toml$/.test(path)),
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

const reviewers = {
    'contract-reviewer': ['youtick-contract-review', 'near-contract-audit'],
    'payment-reviewer': ['youtick-payment-flow'],
    'access-reviewer': ['youtick-near-auth', 'youtick-stream'],
};

for (const [role, expectedSkills] of Object.entries(reviewers)) {
    test(`${role} uses the same review scope and skills in Claude Code and Codex`, () => {
        const claude = `.claude/agents/${role}.md`;
        const codex = `.codex/agents/${role}.toml`;
        for (const path of [claude, codex]) assert.ok(guidance.includes(path), `Missing tracked ${path}`);
        const route = readFileSync('AGENTS.md', 'utf8').split('\n').find(line => line.startsWith('| `' + role + '` |'));
        assert.ok(route, `Missing route for ${role}`);
        assert.deepEqual([...route.matchAll(/`([\w-]+)`/g)].map(match => match[1]), [role, ...expectedSkills]);

        const reviewer = readFileSync(claude, 'utf8');
        const header = reviewer.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
        assert.ok(header, `Missing frontmatter in ${claude}`);
        assert.deepEqual([...header.matchAll(/^([\w-]+):/gm)].map(match => match[1]).sort(),
            ['description', 'model', 'name', 'permissionMode', 'skills', 'tools']);
        assert.equal(header.match(/^name: (.+)$/m)?.[1], role);
        assert.match(header, /^permissionMode: plan$/m);
        assert.match(header, /^model: inherit$/m);
        const tools = header.match(/^tools: (.+)$/m)?.[1].split(',').map(tool => tool.trim());
        assert.deepEqual(tools?.sort(), ['Glob', 'Grep', 'Read']);
        const list = header.match(/^skills:((?:\r?\n +- [\w-]+)+)/m);
        assert.deepEqual(list?.[1].trim().split(/\r?\n/).map(line => line.trim().slice(2)), expectedSkills);
        assert.match(reviewer, /AGENTS\.md#independent-reviews/);

        const source = readFileSync(codex, 'utf8');
        assert.equal(source.match(/^name = "(.+)"$/m)?.[1], role);
        const description = header.match(/^description: (.+)$/m)?.[1];
        assert.ok(description);
        assert.equal(source.match(/^description = "(.+)"$/m)?.[1], description);
        const instructions = source.match(/^developer_instructions = """\r?\n([\s\S]*?)\r?\n"""$/m)?.[1];
        assert.match(instructions, /read-only/i);
        assert.match(instructions, /AGENTS\.md/);
        assert.match(instructions, /Do not call tools, edit files or perform external actions\./);
        for (const skill of expectedSkills) {
            assert.ok(skills.includes(`.agents/skills/${skill}/SKILL.md`), skill);
            assert.ok(instructions.includes(skill), skill);
        }
        const features = source.split(/^\[features\]\r?\n/m)[1];
        assert.ok(features);
        assert.deepEqual(features.trim().split(/\r?\n/).sort(), [
            'apps = false', 'memories = false', 'plugins = false',
            'request_permissions_tool = false', 'shell_tool = false',
        ]);
    });
}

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
            for (const [, path] of line.matchAll(/`((?:apps|contracts|workers|protocol|read-model|scripts|docs|\.github|\.agents|\.claude|\.codex)\/[\w./()-]+)`/g)) {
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
