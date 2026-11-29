// Container supervisor, in-process on ephemeral ports: secret/storage validation, personal
// tokens only, readiness through draining, member refresh, final backup and redaction.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmod, mkdir, readFile, readdir, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {issueMemberToken} from '@pairlobby/local-server';
import {cleanup, FORBIDDEN_PORTS, accountHandle, assertNoCanary, canary, errorText, scratch, supervisorModule, waitFor} from './helpers.mjs';

const {SupervisorError, startSupervisor} = await supervisorModule();

async function installation(t, {members = 1} = {}) {
    const root = await scratch(t);
    const paths = {
        dataDirectory: join(root, 'data'),
        backupDirectory: join(root, 'backups'),
        createTokenFile: join(root, 'secrets', 'create-token'),
        membersFile: join(root, 'secrets', 'members.jsonl'),
    };
    await mkdir(paths.dataDirectory, {mode: 0o700});
    await mkdir(paths.backupDirectory, {mode: 0o700});
    await mkdir(join(root, 'secrets'), {mode: 0o700});
    const createToken = `ct_${randomBytes(24).toString('hex')}`;
    await writeFile(paths.createTokenFile, `${createToken}\n`, {mode: 0o600});
    const tokens = [];
    const lines = [];
    for (let index = 0; index < members; index += 1) {
        const issued = await issueMemberToken(`member${index}`);
        tokens.push(issued.token);
        lines.push(JSON.stringify(issued.line));
    }
    await writeFile(paths.membersFile, lines.join('\n'), {mode: 0o600});
    return {root, paths, createToken, tokens};
}

function options(paths, logs, overrides = {}) {
    return {
        paths,
        network: {host: '127.0.0.1', port: 0, publicUrl: 'http://127.0.0.1:1', readinessHost: '127.0.0.1', readinessPort: 0},
        schedule: {backupIntervalSeconds: 3600, backupKeep: 3, shutdownGraceSeconds: 20},
        runtimeVersion: '0.37.0',
        log: (line) => logs.push(line),
        ...overrides,
    };
}

async function start(t, setup, logs, overrides) {
    const supervisor = await startSupervisor(options(setup.paths, logs, overrides));
    cleanup(t, () => supervisor.stop('test-cleanup'));
    assert.ok(!FORBIDDEN_PORTS.has(supervisor.relayPort));
    assert.ok(!FORBIDDEN_PORTS.has(supervisor.readinessPort));
    return supervisor;
}

const readiness = async (supervisor) => (await fetch(`http://127.0.0.1:${supervisor.readinessPort}/readyz`)).status;

test('starts ready; a personal token logs in; the create token does not', async (t) => {
    const setup = await installation(t);
    const logs = [];
    const supervisor = await start(t, setup, logs);
    assert.equal(await readiness(supervisor), 200);
    assert.equal(await accountHandle(supervisor.relayUrl, setup.tokens[0]), 'member0');
    assert.equal(await accountHandle(supervisor.relayUrl, setup.createToken), null, 'team-token login is enabled');
    assert.equal(await accountHandle(supervisor.relayUrl, `plm_${randomBytes(16).toString('hex')}`), null);
    const text = JSON.stringify(logs);
    assertNoCanary(assert, text, setup.createToken, 'supervisor log');
    assertNoCanary(assert, text, setup.tokens[0], 'supervisor log');
});

test('single member file without a final newline starts (regression)', async (t) => {
    const setup = await installation(t, {members: 1});
    const supervisor = await start(t, setup, []);
    assert.equal(await accountHandle(supervisor.relayUrl, setup.tokens[0]), 'member0');
});

test('refuses an empty members file', async (t) => {
    const setup = await installation(t, {members: 0});
    await assert.rejects(startSupervisor(options(setup.paths, [])), (error) => error instanceof SupervisorError && error.code === 'members_empty');
});

test('refuses an invalid members file without echoing it', async (t) => {
    const setup = await installation(t);
    const marker = canary('startup');
    await writeFile(setup.paths.membersFile, `{"handle":"x","tokenSha256":"${marker}"`, {mode: 0o600});
    const logs = [];
    await assert.rejects(startSupervisor(options(setup.paths, logs)), (error) => {
        assert.ok(error instanceof SupervisorError);
        assert.equal(error.code, 'members_invalid');
        assertNoCanary(assert, errorText(error), marker, 'startup error');
        return true;
    });
    assertNoCanary(assert, JSON.stringify(logs), marker, 'startup log');
});

test('refuses group/world-readable secret files', async (t) => {
    const setup = await installation(t);
    await chmod(setup.paths.createTokenFile, 0o644);
    await assert.rejects(startSupervisor(options(setup.paths, [])), (error) => error.code === 'create_token_unusable');
    await chmod(setup.paths.createTokenFile, 0o600);
    await chmod(setup.paths.membersFile, 0o640);
    await assert.rejects(startSupervisor(options(setup.paths, [])), (error) => error.code === 'members_unreadable');
});

test('refuses missing or unwritable data storage', async (t) => {
    const setup = await installation(t);
    await assert.rejects(startSupervisor(options({...setup.paths, dataDirectory: join(setup.root, 'missing')}, [])), (error) => error.code === 'data_not_writable');
    if (process.getuid?.() !== 0) {
        await chmod(setup.paths.dataDirectory, 0o500);
        cleanup(t, () => chmod(setup.paths.dataDirectory, 0o700));
        await assert.rejects(startSupervisor(options(setup.paths, [])), (error) => error.code === 'data_not_writable');
    }
});

test('atomic member replacement is picked up; revocation takes effect; invalid refresh keeps the last valid map', async (t) => {
    const setup = await installation(t);
    const logs = [];
    const supervisor = await start(t, setup, logs);
    const added = await issueMemberToken('newcomer');
    const current = await readFile(setup.paths.membersFile, 'utf8');
    const replace = async (content) => {
        const temp = `${setup.paths.membersFile}.tmp-${process.pid}`;
        await writeFile(temp, content, {mode: 0o600});
        await rename(temp, setup.paths.membersFile);
    
    };
    await replace(`${current}\n${JSON.stringify(added.line)}\n`);
    await waitFor(async () => (await accountHandle(supervisor.relayUrl, added.token)) === 'newcomer');
    // Revoke member0.
    await replace(`${JSON.stringify(added.line)}\n`);
    await waitFor(async () => (await accountHandle(supervisor.relayUrl, setup.tokens[0])) === null);
    // Invalid refresh: previous map (newcomer only) stays in force, nothing leaks.
    const marker = canary('refresh');
    await replace(`{"handle":"evil","tokenSha256":"${marker}"\n`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await accountHandle(supervisor.relayUrl, added.token), 'newcomer');
    assert.equal(await accountHandle(supervisor.relayUrl, setup.tokens[0]), null);
    assertNoCanary(assert, JSON.stringify(logs), marker, 'refresh log');
    assertNoCanary(assert, JSON.stringify(logs), added.token, 'refresh log');
});

test('stop marks unready, stops the relay, writes a final manifest backup and exits 0', async (t) => {
    const setup = await installation(t);
    const supervisor = await startSupervisor(options(setup.paths, []));
    assert.equal(supervisor.state(), 'ready');
    const readinessPort = supervisor.readinessPort;
    const stopping = supervisor.stop('SIGTERM');
    assert.equal(supervisor.state(), 'draining');
    const during = await fetch(`http://127.0.0.1:${readinessPort}/readyz`).then((r) => r.status, () => 'closed');
    assert.ok(during === 503 || during === 'closed', `readiness during drain: ${during}`);
    const code = await stopping;
    assert.equal(code, 0);
    assert.equal(supervisor.state(), 'stopped');
    const names = await readdir(setup.paths.backupDirectory);
    assert.ok(names.some((name) => /manifest/i.test(name)), `no manifest in ${names.join(',')}`);
    await assert.rejects(fetch(`${supervisor.relayUrl}/health`));
    assert.equal(await supervisor.stop('again'), 0, 'stop is not idempotent');
});

test('periodic backups run on the configured interval', async (t) => {
    const setup = await installation(t);
    const supervisor = await start(t, setup, [], {schedule: {backupIntervalSeconds: 1, backupKeep: 5, shutdownGraceSeconds: 20}});
    await waitFor(async () => (await readdir(setup.paths.backupDirectory)).some((name) => /manifest/i.test(name)), {timeoutMs: 10_000});
    assert.equal(supervisor.state(), 'ready');
});

test('operator status exposes successful backup time without secret material', async (t) => {
    const setup = await installation(t);
    const supervisor = await start(t, setup, []);
    assert.equal(supervisor.backupHealth().lastSuccessfulBackupAt, null);
    assert.equal(await supervisor.backupNow(), true);
    const response = await fetch(`http://127.0.0.1:${supervisor.readinessPort}/status`);
    const status = await response.json();
    assert.ok(Number.isFinite(Date.parse(status.backup.lastSuccessfulBackupAt)));
    assert.equal(status.backup.lastFailureCode, null);
    assert.ok(!JSON.stringify(status).includes(setup.createToken));
});

test('missing live data with existing backup evidence refuses a silent empty start', async (t) => {
    const setup = await installation(t);
    await writeFile(join(setup.paths.backupDirectory,'backup-fixture.manifest.json'),'{}');
    await assert.rejects(startSupervisor(options(setup.paths,[])), (error) => error.code === 'restore_required');
});
