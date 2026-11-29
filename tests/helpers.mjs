// Shared helpers for behavior tests. Every test works in its own disposable directory and
// never touches an installed PairLobby data directory. Tests avoid ports 8790/8791 so they
// cannot disturb a local relay; that is a test rule, not a product restriction.
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DIST = join(ROOT, 'dist');
export const CLI = join(DIST, 'packages/admin/src/cli.js');
export const FORBIDDEN_PORTS = new Set([8790, 8791]);

export const configModule = () => import(join(DIST, 'packages/config/src/index.js'));
export const membersModule = () => import(join(DIST, 'packages/admin/src/members.js'));
export const backupModule = () => import(join(DIST, 'packages/admin/src/backup.js'));
export const composeModule = () => import(join(DIST, 'targets/compose/src/index.js'));
export const supervisorModule = () => import(join(DIST, 'packaging/container/src/supervisor.js'));

/** A unique marker that must never appear in any output when it was placed in secret input. */
export function canary(label = 'secret') {
    return `CANARY_${label}_${randomBytes(12).toString('hex')}`;
}

/** A fresh temporary directory, removed by the returned cleanup. */
export async function scratch(t, prefix = 'relay-deploy-test-') {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    cleanup(t, () => rm(directory, {recursive: true, force: true}));
    return directory;
}

/** Collects every string in an error: message, code, stack and causes. */
export function errorText(error) {
    const parts = [];
    let current = error;
    for (let depth = 0; current && depth < 5; depth += 1) {
        parts.push(String(current.message ?? ''), String(current.code ?? ''), String(current.stack ?? ''));
        try {
            parts.push(JSON.stringify(current));
        } catch {
            // Circular: the fields above suffice.
        }
        current = current.cause;
    }
    return parts.join('\n');
}

/** Runs the admin CLI; resolves with exit code and captured output. */
export function runCli(args, {cwd = ROOT, env = {}, timeoutMs = 20_000} = {}) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, [CLI, ...args], {cwd, env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.on('error', reject);
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolvePromise({code, signal, stdout, stderr, output: `${stdout}\n${stderr}`});
        });
    });
}

/** Runs a command (docker etc.) without a shell; arguments are never interpolated. */
export function run(command, args, {cwd = ROOT, env = {}, baseEnv = process.env, timeoutMs = 600_000, input} = {}) {
    return new Promise((resolvePromise) => {
        const child = spawn(command, args, {cwd, env: {...baseEnv, ...env}, stdio: ['pipe', 'pipe', 'pipe']});
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.on('error', (error) => {
            clearTimeout(timer);
            resolvePromise({code: -1, stdout, stderr: `${stderr}${error.message}`, output: `${stdout}\n${stderr}`});
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolvePromise({code, stdout, stderr, output: `${stdout}\n${stderr}`});
        });
        if (input !== undefined) {
            child.stdin.end(input);
        } else {
            child.stdin.end();
        }
    });
}

export async function waitFor(check, {timeoutMs = 30_000, intervalMs = 200} = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) {
                return value;
            }
        } catch (error) {
            last = error;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`timed out waiting${last ? `: ${last.message}` : ''}`);
}

/** Asks the relay which member a personal token logs in as; null when refused. */
export async function accountHandle(relayUrl, token) {
    const response = await fetch(`${relayUrl}/api/online/account`, {headers: {'x-pairlobby-account-token': token}, redirect: 'error'});
    if (response.status !== 200) {
        return null;
    }
    const body = await response.json();
    return body.handle ?? 'team';
}

export function assertNoCanary(assert, text, marker, where) {
    assert.ok(!String(text).includes(marker), `${where} leaked secret input`);
}

/** Reserve a safe ephemeral test port long enough to learn its number. */
export async function freePort() {
    const server = createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return FORBIDDEN_PORTS.has(port) ? freePort() : port;
}

// Release resources before deleting the directories they still use. Node's ordinary
// after hooks run in registration order, so keep one explicit LIFO cleanup stack.
const cleanupStacks = new WeakMap();
export function cleanup(t, action) {
    let stack = cleanupStacks.get(t);
    if (!stack) {
        stack = [];
        cleanupStacks.set(t, stack);
        t.after(async () => {
            const errors = [];
            for (const dispose of stack.reverse()) {
                try { await dispose(); } catch (error) { errors.push(error); }
            }
            cleanupStacks.delete(t);
            if (errors.length) throw new AggregateError(errors, 'Test resource cleanup failed');
        });
    }
    stack.push(action);
}
