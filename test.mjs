import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    DEFAULT_CONFIG,
    buildBwrapArgs,
    discoverSkills,
    execInSandbox,
    parseSkillFrontmatter,
    runBootstrap,
    sanitizeSlug,
} from './index.mjs';

test('sanitizeSlug handles normal, Unicode, and traversal inputs', () => {
    assert.equal(sanitizeSlug('Alice'), 'alice');
    assert.equal(sanitizeSlug('  My Group!  '), 'my_group');
    assert.equal(sanitizeSlug('../etc/passwd'), 'etc_passwd');
    assert.equal(sanitizeSlug('..', 'fallback'), 'fallback');
    assert.equal(sanitizeSlug('', 'fallback'), 'fallback');
    assert.equal(sanitizeSlug('Алиса 2'), 'алиса_2');
});

test('parseSkillFrontmatter parses name and description', () => {
    const md = `---
name: end-of-day
description: "Write daily diary and update MEMORY.md"
---
Body text here.
`;
    const fm = parseSkillFrontmatter(md);
    assert.equal(fm.name, 'end-of-day');
    assert.equal(fm.description, 'Write daily diary and update MEMORY.md');
    assert.deepEqual(parseSkillFrontmatter('No frontmatter here'), {});
});

test('discoverSkills merges global and character skills with char override', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-shell-skills-'));
    try {
        fs.mkdirSync(path.join(tmp, 'skills', 'end-of-day'), { recursive: true });
        fs.writeFileSync(
            path.join(tmp, 'skills', 'end-of-day', 'SKILL.md'),
            '---\nname: end-of-day\ndescription: Global EOD\n---\nbody\n',
        );
        fs.mkdirSync(path.join(tmp, 'chars', 'alice', 'skills', 'end-of-day'), { recursive: true });
        fs.writeFileSync(
            path.join(tmp, 'chars', 'alice', 'skills', 'end-of-day', 'SKILL.md'),
            '---\nname: end-of-day\ndescription: Alice custom EOD\n---\nbody\n',
        );
        fs.mkdirSync(path.join(tmp, 'chars', 'alice', 'skills', 'notes'), { recursive: true });
        fs.writeFileSync(
            path.join(tmp, 'chars', 'alice', 'skills', 'notes', 'SKILL.md'),
            '---\nname: notes\ndescription: Personal notes\n---\nbody\n',
        );

        const skills = discoverSkills(tmp, 'alice');
        assert.equal(skills.length, 2);
        const eod = skills.find((s) => s.name === 'end-of-day');
        assert.equal(eod.scope, 'char');
        assert.equal(eod.path, '/home/alice/skills/end-of-day/SKILL.md');
        assert.equal(eod.description, 'Alice custom EOD');

        const bobSkills = discoverSkills(tmp, 'bob');
        assert.equal(bobSkills.length, 1);
        assert.equal(bobSkills[0].scope, 'global');
        assert.equal(bobSkills[0].path, '/skills/end-of-day/SKILL.md');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('buildBwrapArgs configures group modes and network policy', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-shell-args-'));
    try {
        const cfg = { ...DEFAULT_CONFIG, homesRoot: tmp, allowNetwork: false };

        const r1 = buildBwrapArgs({ command: 'pwd', charSlug: 'alice', groupSlug: 'crew', groupMode: 'char-and-shared', config: cfg });
        assert.equal(r1.homeDir, '/home/alice');
        assert.equal(r1.sharedDir, '/shared');
        assert.ok(r1.args.includes('--unshare-net'));
        assert.ok(r1.args.includes('/shared'));

        const r2 = buildBwrapArgs({ command: 'pwd', charSlug: 'alice', groupSlug: 'crew', groupMode: 'group-only', config: cfg });
        assert.equal(r2.homeDir, '/home/crew');
        assert.equal(r2.sharedDir, '/home/crew');

        const r3 = buildBwrapArgs({ command: 'pwd', charSlug: 'alice', groupSlug: 'crew', groupMode: 'char-only', config: cfg });
        assert.equal(r3.homeDir, '/home/alice');
        assert.equal(r3.sharedDir, null);
        assert.ok(!r3.args.includes('/shared'));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('live bwrap: per-char home isolation, group /shared, RO mount, raw newlines, bootstrap, timeout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-shell-live-'));
    const roDir = path.join(tmp, 'readonly-data');
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(path.join(roDir, 'sample.md'), 'Para 1\n\nPara 2\n\n"Quoted"\n');

    const homesRoot = path.join(tmp, 'homes');
    const config = {
        ...DEFAULT_CONFIG,
        homesRoot,
        allowNetwork: false,
        defaultTimeoutMs: 5000,
        roMounts: [{ host: roDir, guest: '/book' }],
    };

    try {
        // 1. Character home, synthetic /etc/passwd identity, & host isolation
        const res1 = await execInSandbox({
            command: 'whoami && pwd && echo "$HOME" && echo "secret-a" > ~/private.txt && ls /home',
            charSlug: 'alice',
            config,
        });
        assert.equal(res1.exitCode, 0, res1.stderr);
        assert.match(res1.stdout, /^alice\n\/home\/alice\n\/home\/alice\nalice\n$/);

        // Host ~/.ssh must not be visible
        const sshCheck = await execInSandbox({
            command: `test -e "${os.homedir()}/.ssh" && echo LEAKED || echo ISOLATED`,
            charSlug: 'alice',
            config,
        });
        assert.equal(sshCheck.stdout.trim(), 'ISOLATED');

        // 2. RO mount preserves raw \n\n and blocks writes
        const catRes = await execInSandbox({
            command: 'cat /book/sample.md',
            charSlug: 'alice',
            config,
        });
        assert.equal(catRes.exitCode, 0);
        assert.equal(catRes.stdout, 'Para 1\n\nPara 2\n\n"Quoted"\n');

        const writeRo = await execInSandbox({
            command: 'touch /book/nope.txt',
            charSlug: 'alice',
            config,
        });
        assert.notEqual(writeRo.exitCode, 0);

        // 3. Group char-and-shared: Alice writes /shared, Bob reads /shared, Bob cannot see Alice's home
        const g1 = await execInSandbox({
            command: 'echo "hello from alice" > /shared/msg.txt',
            charSlug: 'alice',
            groupSlug: 'study',
            groupMode: 'char-and-shared',
            config,
        });
        assert.equal(g1.exitCode, 0, g1.stderr);

        const g2 = await execInSandbox({
            command: 'cat /shared/msg.txt && (test -e /home/alice && echo LEAK || echo PRIVATE)',
            charSlug: 'bob',
            groupSlug: 'study',
            groupMode: 'char-and-shared',
            config,
        });
        assert.equal(g2.exitCode, 0, g2.stderr);
        assert.equal(g2.stdout, 'hello from alice\nPRIVATE\n');

        // 4. Bootstrap: missing -> exists:false; present -> runs inside bwrap
        const bMissing = await runBootstrap({ charSlug: 'bob', config });
        assert.equal(bMissing.exists, false);

        const charlieDir = path.join(homesRoot, 'chars', 'charlie');
        fs.mkdirSync(charlieDir, { recursive: true });
        fs.writeFileSync(path.join(charlieDir, 'bootstrap.sh'), '#!/usr/bin/env bash\necho "Bootstrapped $HOME"\n');
        const bOk = await runBootstrap({ charSlug: 'charlie', config });
        assert.equal(bOk.exists, true);
        assert.equal(bOk.exitCode, 0);
        assert.equal(bOk.output, 'Bootstrapped /home/charlie\n');

        // 5. Timeout enforcement
        const tRes = await execInSandbox({
            command: 'sleep 10',
            charSlug: 'alice',
            timeoutMs: 1000,
            config,
        });
        assert.equal(tRes.timedOut, true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
