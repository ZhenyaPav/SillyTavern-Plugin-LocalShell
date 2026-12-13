import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import express from 'express';

const execFileAsync = promisify(execFile);
const __dirname = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const ST_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_CONFIG_PATH = path.join(__dirname, 'config.json');

export const info = {
    id: 'local-shell',
    name: 'Local Shell (Bubblewrap)',
    description: 'Sandboxed per-character shell execution via bubblewrap with skills and session bootstrap support.',
};

export const DEFAULT_CONFIG = {
    homesRoot: 'data/default-user/shell-homes',
    allowNetwork: true,
    defaultTimeoutMs: 30000,
    maxTimeoutMs: 120000,
    maxOutputBytes: 262144,
    roMounts: [],
    rwMounts: [],
};

const VALID_GROUP_MODES = new Set(['char-and-shared', 'group-only', 'char-only']);
const activeChildren = new Set();

/**
 * Sanitize a character or group identifier into a safe Linux path/user slug.
 * Preserves Unicode letters/numbers, lowercases, replaces separators with '_'.
 * @param {string} raw
 * @param {string} [fallback='default']
 * @returns {string}
 */
export function sanitizeSlug(raw, fallback = 'default') {
    if (typeof raw !== 'string') return fallback;
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, '_')
        .replace(/^[_-]+|[_-]+$/g, '')
        .slice(0, 64);

    if (!cleaned || cleaned === '.' || cleaned === '..') {
        return fallback;
    }
    return cleaned;
}

/**
 * Load server-side plugin configuration from disk, creating defaults if absent.
 * @param {string} [configPath=DEFAULT_CONFIG_PATH]
 * @returns {typeof DEFAULT_CONFIG}
 */
export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
    try {
        if (!fs.existsSync(configPath)) {
            fs.mkdirSync(path.dirname(configPath), { recursive: true });
            fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
            return { ...DEFAULT_CONFIG };
        }
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return {
            homesRoot: typeof parsed.homesRoot === 'string' && parsed.homesRoot.trim()
                ? parsed.homesRoot.trim()
                : DEFAULT_CONFIG.homesRoot,
            allowNetwork: typeof parsed.allowNetwork === 'boolean'
                ? parsed.allowNetwork
                : DEFAULT_CONFIG.allowNetwork,
            defaultTimeoutMs: Number.isFinite(parsed.defaultTimeoutMs) && parsed.defaultTimeoutMs > 0
                ? Math.floor(parsed.defaultTimeoutMs)
                : DEFAULT_CONFIG.defaultTimeoutMs,
            maxTimeoutMs: Number.isFinite(parsed.maxTimeoutMs) && parsed.maxTimeoutMs > 0
                ? Math.floor(parsed.maxTimeoutMs)
                : DEFAULT_CONFIG.maxTimeoutMs,
            maxOutputBytes: Number.isFinite(parsed.maxOutputBytes) && parsed.maxOutputBytes > 0
                ? Math.floor(parsed.maxOutputBytes)
                : DEFAULT_CONFIG.maxOutputBytes,
            roMounts: Array.isArray(parsed.roMounts) ? parsed.roMounts : [],
            rwMounts: Array.isArray(parsed.rwMounts) ? parsed.rwMounts : [],
        };
    } catch (error) {
        console.error('[local-shell] Failed to load config.json, using defaults:', error);
        return { ...DEFAULT_CONFIG };
    }
}

/**
 * Resolve homesRoot relative to SillyTavern root when not absolute.
 * @param {string} homesRoot
 * @returns {string}
 */
export function resolveHomesRoot(homesRoot) {
    return path.isAbsolute(homesRoot) ? homesRoot : path.resolve(ST_ROOT, homesRoot);
}

/**
 * Parse YAML frontmatter (name, description) from a SKILL.md string.
 * @param {string} content
 * @returns {{ name?: string, description?: string }}
 */
export function parseSkillFrontmatter(content) {
    if (typeof content !== 'string') return {};
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!match) return {};

    const lines = match[1].split(/\r?\n/);
    const result = {};
    let currentKey = null;
    let blockLines = [];

    const flushBlock = () => {
        if (currentKey) {
            result[currentKey] = blockLines.join('\n').trim();
            currentKey = null;
            blockLines = [];
        }
    };

    for (const line of lines) {
        if (currentKey) {
            if (/^[ \t]+/.test(line) || line.trim() === '') {
                blockLines.push(line.replace(/^[ \t]{2}/, ''));
                continue;
            }
            flushBlock();
        }

        const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (!kv) continue;
        const key = kv[1].toLowerCase();
        const rawVal = kv[2].trim();

        if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
            currentKey = key;
            blockLines = [];
        } else {
            let val = rawVal;
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            result[key] = val;
        }
    }
    flushBlock();

    return result;
}

/**
 * Discover skills from global <homesRoot>/skills and character <homesRoot>/chars/<char>/skills.
 * Character skills override global skills of the same name.
 * @param {string} homesRootAbs
 * @param {string} charSlug
 * @returns {Array<{ name: string, description: string, path: string, scope: 'global' | 'char' }>}
 */
export function discoverSkills(homesRootAbs, charSlug) {
    const byName = new Map();

    const scanDir = (hostBase, guestBase, scope) => {
        if (!fs.existsSync(hostBase)) return;
        let entries;
        try {
            entries = fs.readdirSync(hostBase, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
            const skillFile = path.join(hostBase, entry.name, 'SKILL.md');
            if (!fs.existsSync(skillFile)) continue;
            try {
                const raw = fs.readFileSync(skillFile, 'utf8');
                const fm = parseSkillFrontmatter(raw);
                const name = (fm.name || entry.name).trim();
                const description = (fm.description || '').trim();
                if (!name) continue;
                byName.set(name, {
                    name,
                    description,
                    path: `${guestBase}/${entry.name}/SKILL.md`,
                    scope,
                });
            } catch {
                // Skip unreadable skill files
            }
        }
    };

    scanDir(path.join(homesRootAbs, 'skills'), '/skills', 'global');
    scanDir(path.join(homesRootAbs, 'chars', charSlug, 'skills'), `/home/${charSlug}/skills`, 'char');

    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Add a host top-level system path (/bin, /lib, /lib64, /sbin) preserving symlinks on merged-usr systems.
 * @param {string[]} args
 * @param {string} sysPath
 */
function addSystemEntry(args, sysPath) {
    try {
        const stat = fs.lstatSync(sysPath);
        if (stat.isSymbolicLink()) {
            args.push('--symlink', fs.readlinkSync(sysPath), sysPath);
        } else if (stat.isDirectory()) {
            args.push('--ro-bind', sysPath, sysPath);
        }
    } catch {
        // Path does not exist on this distro
    }
}

/**
 * Ensure synthetic per-character /etc/passwd and /etc/group files exist so tools like
 * ssh, git, whoami, and python resolve getpwuid(uid) to <homeUser> and <homeDir>
 * without exposing the host's /etc/passwd.
 * @param {string} homesRootAbs
 * @param {string} homeUser
 * @param {string} homeDir
 * @returns {{ passwdPath: string, groupPath: string }}
 */
function ensureSyntheticIdentityFiles(homesRootAbs, homeUser, homeDir) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
    const etcDir = path.join(homesRootAbs, '.bwrap-etc');
    fs.mkdirSync(etcDir, { recursive: true });

    const passwdLines = uid === 0
        ? [`${homeUser}:x:0:0:${homeUser}:${homeDir}:/bin/bash`]
        : [
            'root:x:0:0:root:/root:/bin/bash',
            `${homeUser}:x:${uid}:${gid}:${homeUser}:${homeDir}:/bin/bash`,
        ];
    const groupLines = gid === 0
        ? [`${homeUser}:x:0:`]
        : [
            'root:x:0:',
            `${homeUser}:x:${gid}:`,
        ];

    const passwdContent = passwdLines.join('\n') + '\n';
    const groupContent = groupLines.join('\n') + '\n';

    const passwdPath = path.join(etcDir, `${homeUser}.passwd`);
    const groupPath = path.join(etcDir, `${homeUser}.group`);

    if (!fs.existsSync(passwdPath) || fs.readFileSync(passwdPath, 'utf8') !== passwdContent) {
        fs.writeFileSync(passwdPath, passwdContent, { mode: 0o644 });
    }
    if (!fs.existsSync(groupPath) || fs.readFileSync(groupPath, 'utf8') !== groupContent) {
        fs.writeFileSync(groupPath, groupContent, { mode: 0o644 });
    }

    return { passwdPath, groupPath };
}

/**
 * Build bubblewrap CLI arguments for a sandboxed command execution.
 * Ensures per-character and group host directories exist.
 * @param {object} options
 * @param {string} options.command
 * @param {string} options.charSlug
 * @param {string|null} [options.groupSlug]
 * @param {'char-and-shared'|'group-only'|'char-only'} [options.groupMode='char-and-shared']
 * @param {string|null} [options.cwd]
 * @param {typeof DEFAULT_CONFIG} options.config
 * @returns {{ args: string[], homeDir: string, sharedDir: string|null, hostCharDir: string }}
 */
export function buildBwrapArgs({ command, charSlug, groupSlug = null, groupMode = 'char-and-shared', cwd = null, config }) {
    const mode = VALID_GROUP_MODES.has(groupMode) ? groupMode : 'char-and-shared';
    const homesRootAbs = resolveHomesRoot(config.homesRoot);

    const hostCharDir = path.join(homesRootAbs, 'chars', charSlug);
    const hostGroupDir = groupSlug ? path.join(homesRootAbs, 'groups', groupSlug) : null;
    const hostGlobalSkillsDir = path.join(homesRootAbs, 'skills');

    let homeDir = `/home/${charSlug}`;
    let homeUser = charSlug;
    let sharedDir = null;

    const args = [
        '--die-with-parent',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
    ];

    if (!config.allowNetwork) {
        args.push('--unshare-net');
    }

    // Core read-only OS runtime
    args.push('--ro-bind', '/usr', '/usr');
    for (const sysPath of ['/bin', '/sbin', '/lib', '/lib64']) {
        addSystemEntry(args, sysPath);
    }

    // Selective read-only /etc files (TLS certs, DNS, locale, dynamic linker)
    const etcPaths = [
        '/etc/alternatives',
        '/etc/ssl',
        '/etc/ca-certificates',
        '/etc/ld.so.cache',
        '/etc/ld.so.conf',
        '/etc/ld.so.conf.d',
        '/etc/nsswitch.conf',
        '/etc/hosts',
        '/etc/localtime',
        '/etc/timezone',
        '/etc/profile',
        '/etc/bash.bashrc',
    ];
    if (config.allowNetwork) {
        etcPaths.push('/etc/resolv.conf');
    }
    for (const etcPath of etcPaths) {
        if (fs.existsSync(etcPath)) {
            args.push('--ro-bind', etcPath, etcPath);
        }
    }

    // Virtual filesystems
    args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

    // Global shared skills (RO)
    if (fs.existsSync(hostGlobalSkillsDir)) {
        args.push('--ro-bind', hostGlobalSkillsDir, '/skills');
    }

    // Character & group workspaces
    if (groupSlug && mode === 'group-only') {
        fs.mkdirSync(hostGroupDir, { recursive: true });
        homeDir = `/home/${groupSlug}`;
        homeUser = groupSlug;
        sharedDir = homeDir;
        args.push('--bind', hostGroupDir, homeDir);
    } else {
        fs.mkdirSync(hostCharDir, { recursive: true });
        args.push('--bind', hostCharDir, homeDir);
        if (groupSlug && mode === 'char-and-shared') {
            fs.mkdirSync(hostGroupDir, { recursive: true });
            sharedDir = '/shared';
            args.push('--bind', hostGroupDir, sharedDir);
        }
    }

    // Dynamic synthetic /etc/passwd and /etc/group for the active character/group
    const { passwdPath, groupPath } = ensureSyntheticIdentityFiles(homesRootAbs, homeUser, homeDir);
    args.push('--ro-bind', passwdPath, '/etc/passwd', '--ro-bind', groupPath, '/etc/group');

    // Extra server-configured read-only and read-write mounts
    const addConfiguredMounts = (mounts, flag) => {
        for (const m of mounts) {
            if (!m || typeof m.host !== 'string' || typeof m.guest !== 'string') continue;
            if (!path.isAbsolute(m.host) || !path.isAbsolute(m.guest)) {
                console.warn(`[local-shell] Skipping non-absolute mount: ${JSON.stringify(m)}`);
                continue;
            }
            if (!fs.existsSync(m.host)) {
                console.warn(`[local-shell] Skipping missing host mount path: ${m.host}`);
                continue;
            }
            args.push(flag, m.host, m.guest);
        }
    };

    addConfiguredMounts(config.roMounts, '--ro-bind');
    addConfiguredMounts(config.rwMounts, '--bind');

    // Clean environment
    args.push(
        '--clearenv',
        '--setenv', 'HOME', homeDir,
        '--setenv', 'USER', homeUser,
        '--setenv', 'PATH', `${homeDir}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
        '--setenv', 'LANG', 'C.UTF-8',
        '--setenv', 'TERM', 'dumb',
        '--chdir', homeDir,
    );

    // Command invocation (pass command as argv, never shell-interpolated on host)
    const cleanCwd = typeof cwd === 'string' && cwd.trim() && !cwd.includes('\0') ? cwd.trim() : null;
    if (cleanCwd && cleanCwd !== homeDir) {
        args.push('--', 'bash', '-lc', 'cd -- "$1" && shift && exec bash -lc "$1"', '_', cleanCwd, command);
    } else {
        args.push('--', 'bash', '-lc', command);
    }

    return { args, homeDir, sharedDir, hostCharDir };
}

/**
 * Execute a command inside bubblewrap with timeout and output byte-cap enforcement.
 * @param {object} options
 * @param {string} options.command
 * @param {string} options.charSlug
 * @param {string|null} [options.groupSlug]
 * @param {'char-and-shared'|'group-only'|'char-only'} [options.groupMode='char-and-shared']
 * @param {string|null} [options.cwd]
 * @param {number} [options.timeoutMs]
 * @param {typeof DEFAULT_CONFIG} options.config
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number|null, timedOut: boolean, truncated: boolean, homeDir: string, sharedDir: string|null }>}
 */
export function execInSandbox({ command, charSlug, groupSlug = null, groupMode = 'char-and-shared', cwd = null, timeoutMs, config }) {
    const effectiveTimeout = Math.min(
        Math.max(1000, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : config.defaultTimeoutMs),
        config.maxTimeoutMs,
    );
    const maxBytes = config.maxOutputBytes;

    const { args, homeDir, sharedDir } = buildBwrapArgs({
        command,
        charSlug,
        groupSlug,
        groupMode,
        cwd,
        config,
    });

    return new Promise((resolve, reject) => {
        // Clear inherited AmbientCapabilities (e.g. CAP_NET_BIND_SERVICE from systemd)
        // before execing bwrap, otherwise bwrap aborts with "Unexpected capabilities".
        const hasSetpriv = fs.existsSync('/usr/bin/setpriv');
        const bin = hasSetpriv ? '/usr/bin/setpriv' : 'bwrap';
        const spawnArgs = hasSetpriv
            ? ['--inh-caps=-all', '--ambient-caps=-all', '--', 'bwrap', ...args]
            : args;

        const child = spawn(bin, spawnArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        activeChildren.add(child);

        const stdoutChunks = [];
        const stderrChunks = [];
        let totalBytes = 0;
        let truncated = false;
        let timedOut = false;
        let killTimer = null;

        const appendChunk = (target, chunk) => {
            if (truncated) return;
            const remaining = maxBytes - totalBytes;
            if (remaining <= 0) {
                truncated = true;
                return;
            }
            if (chunk.length > remaining) {
                target.push(chunk.subarray(0, remaining));
                totalBytes += remaining;
                truncated = true;
            } else {
                target.push(chunk);
                totalBytes += chunk.length;
            }
        };

        child.stdout.on('data', (chunk) => appendChunk(stdoutChunks, chunk));
        child.stderr.on('data', (chunk) => appendChunk(stderrChunks, chunk));

        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            killTimer = setTimeout(() => {
                if (!child.killed) {
                    child.kill('SIGKILL');
                }
            }, 2000);
        }, effectiveTimeout);

        const cleanup = () => {
            clearTimeout(timeoutTimer);
            if (killTimer) clearTimeout(killTimer);
            activeChildren.delete(child);
        };

        child.on('error', (error) => {
            cleanup();
            reject(error);
        });

        child.on('close', (code) => {
            cleanup();
            resolve({
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
                exitCode: code,
                timedOut,
                truncated,
                homeDir,
                sharedDir,
            });
        });
    });
}

/**
 * Run /home/<charSlug>/bootstrap.sh inside bwrap if it exists on disk.
 * @param {object} options
 * @param {string} options.charSlug
 * @param {string|null} [options.groupSlug]
 * @param {'char-and-shared'|'group-only'|'char-only'} [options.groupMode='char-and-shared']
 * @param {number} [options.timeoutMs]
 * @param {typeof DEFAULT_CONFIG} options.config
 */
export async function runBootstrap({ charSlug, groupSlug = null, groupMode = 'char-and-shared', timeoutMs, config }) {
    const homesRootAbs = resolveHomesRoot(config.homesRoot);
    const hostBootstrapPath = path.join(homesRootAbs, 'chars', charSlug, 'bootstrap.sh');

    try {
        if (!fs.existsSync(hostBootstrapPath) || !fs.statSync(hostBootstrapPath).isFile()) {
            return { exists: false, output: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
        }
    } catch {
        return { exists: false, output: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    }

    const res = await execInSandbox({
        command: `bash /home/${charSlug}/bootstrap.sh`,
        charSlug,
        groupSlug,
        groupMode: groupMode === 'group-only' ? 'char-only' : groupMode,
        timeoutMs,
        config,
    });

    return {
        exists: true,
        output: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        truncated: res.truncated,
    };
}

/**
 * Initialize plugin routes on the SillyTavern Express router.
 * @param {import('express').Router} router
 */
export async function init(router) {
    // Ensure default config.json exists on startup
    loadConfig();
    router.use(express.json({ limit: '2mb' }));

    router.get('/status', async (_req, res) => {
        const config = loadConfig();
        let available = false;
        let version = null;
        try {
            const { stdout } = await execFileAsync('bwrap', ['--version'], { timeout: 3000 });
            available = true;
            version = stdout.trim();
        } catch (error) {
            version = error.message;
        }

        res.json({
            available,
            version,
            homesRoot: resolveHomesRoot(config.homesRoot),
            allowNetwork: config.allowNetwork,
            defaultTimeoutMs: config.defaultTimeoutMs,
            maxTimeoutMs: config.maxTimeoutMs,
            maxOutputBytes: config.maxOutputBytes,
            roMounts: config.roMounts,
            rwMounts: config.rwMounts,
        });
    });

    router.get('/skills', (req, res) => {
        const config = loadConfig();
        const homesRootAbs = resolveHomesRoot(config.homesRoot);
        const charSlug = sanitizeSlug(String(req.query.char || ''), 'default');
        const skills = discoverSkills(homesRootAbs, charSlug);
        res.json({ char: charSlug, skills });
    });

    router.post('/bootstrap', async (req, res) => {
        try {
            const config = loadConfig();
            const charSlug = sanitizeSlug(req.body?.char, 'default');
            const groupSlug = req.body?.group ? sanitizeSlug(req.body.group, 'group') : null;
            const groupMode = req.body?.groupMode || 'char-and-shared';
            const timeoutMs = req.body?.timeoutMs;

            const result = await runBootstrap({ charSlug, groupSlug, groupMode, timeoutMs, config });
            res.json(result);
        } catch (error) {
            console.error('[local-shell] Bootstrap error:', error);
            res.status(500).json({ error: error.message });
        }
    });

    router.post('/exec', async (req, res) => {
        try {
            const command = req.body?.command;
            if (typeof command !== 'string' || !command.trim()) {
                return res.status(400).json({ error: 'Missing or empty "command" string.' });
            }

            const config = loadConfig();
            const charSlug = sanitizeSlug(req.body?.char, 'default');
            const groupSlug = req.body?.group ? sanitizeSlug(req.body.group, 'group') : null;
            const groupMode = req.body?.groupMode || 'char-and-shared';
            const cwd = req.body?.cwd ?? null;
            const timeoutMs = req.body?.timeoutMs;

            const result = await execInSandbox({
                command,
                charSlug,
                groupSlug,
                groupMode,
                cwd,
                timeoutMs,
                config,
            });
            res.json(result);
        } catch (error) {
            console.error('[local-shell] Exec error:', error);
            res.status(500).json({ error: error.message });
        }
    });

    console.log('[local-shell] Server plugin initialized.');
}

export async function exit() {
    for (const child of activeChildren) {
        try {
            child.kill('SIGKILL');
        } catch {
            // Ignore already-exited child
        }
    }
    activeChildren.clear();
}
