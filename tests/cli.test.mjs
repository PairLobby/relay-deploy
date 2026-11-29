// CLI: no credential ever reaches stdout/stderr, rejected input is never echoed, and no
// command overwrites an existing file.
import assert from 'node:assert/strict';
import {mkdir, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {cleanup, assertNoCanary, canary, configModule, runCli, scratch} from './helpers.mjs';

const {defaultConfig} = await configModule();

async function initialized(t) {
    const directory = await scratch(t);
    const installation = join(directory, 'install');
    const result = await runCli(['init', '--directory', installation, '--name', 'cli-test']);
    assert.equal(result.code, 0, result.output);
    const createToken = (await readFile(join(installation, 'secrets', 'create-token'), 'utf8')).trim();
    assert.ok(createToken.length >= 16);
    assertNoCanary(assert, result.output, createToken, 'init output');
    const configs = (await readdir(installation)).filter((name) => name.endsWith('.json'));
    assert.equal(configs.length, 1, 'init must create exactly one configuration file');
    const configPath = join(installation, configs[0]);
    return {directory, installation, createToken, configPath, store: join(installation, 'secrets', 'members.jsonl')};
}

test('init creates protected files, credentials/ and a .env with RELAY_UID/RELAY_GID, and refuses to overwrite', async (t) => {
    const {installation, createToken} = await initialized(t);
    if (process.platform !== 'win32') {
        assert.equal((await stat(join(installation, 'secrets', 'create-token'))).mode & 0o077, 0);
        assert.equal((await stat(join(installation, 'secrets', 'members.jsonl'))).mode & 0o077, 0);
        assert.equal((await stat(join(installation, 'secrets'))).mode & 0o077, 0);
        assert.equal((await stat(join(installation, 'credentials'))).mode & 0o077, 0);
    }
    const dotenv = await readFile(join(installation, '.env'), 'utf8');
    assert.match(dotenv, new RegExp(`^RELAY_UID=${process.getuid?.() ?? '\\d+'}$`, 'm'));
    assert.match(dotenv, new RegExp(`^RELAY_GID=${process.getgid?.() ?? '\\d+'}$`, 'm'));
    assertNoCanary(assert, dotenv, createToken, '.env');
    assert.doesNotMatch(dotenv, /TOKEN|SECRET|PASSWORD/i, '.env carries something other than non-secret settings');
    const again = await runCli(['init', '--directory', installation, '--name', 'cli-test']);
    assert.notEqual(again.code, 0);
    assert.equal((await readFile(join(installation, 'secrets', 'create-token'), 'utf8')).trim(), createToken);
    assertNoCanary(assert, again.output, createToken, 'second init output');
});

test('member issue/list/revoke never print credentials or verifiers', async (t) => {
    const {installation, store, createToken} = await initialized(t);
    const tokenOut = join(installation, 'credentials', 'ada.token');
    const issued = await runCli(['member', 'issue', 'ada', '--store', store, '--token-out', tokenOut, '--name', 'Ada', '--json']);
    assert.equal(issued.code, 0, issued.output);
    const token = (await readFile(tokenOut, 'utf8')).trim();
    assert.match(token, /^plm_/);
    if (process.platform !== 'win32') {
        assert.equal((await stat(tokenOut)).mode & 0o077, 0);
    }
    const verifier = JSON.parse((await readFile(store, 'utf8')).trim().split('\n')[0]).tokenSha256;
    const list = await runCli(['member', 'list', '--store', store, '--json']);
    assert.equal(list.code, 0, list.output);
    const plain = await runCli(['member', 'list', '--store', store]);
    for (const [where, output] of [['issue', issued.output], ['list --json', list.output], ['list', plain.output]]) {
        assertNoCanary(assert, output, token, `member ${where}`);
        assertNoCanary(assert, output, verifier, `member ${where}`);
        assertNoCanary(assert, output, createToken, `member ${where}`);
    }
    const listing = JSON.parse(list.stdout);
    assert.deepEqual(listing.members.map((m) => m.handle), ['ada']);
    const reissue = await runCli(['member', 'issue', 'bob', '--store', store, '--token-out', tokenOut]);
    assert.notEqual(reissue.code, 0, 'existing token file was overwritten');
    assert.equal((await readFile(tokenOut, 'utf8')).trim(), token);
    const revoked = await runCli(['member', 'revoke', 'ada', '--store', store, '--json']);
    assert.equal(revoked.code, 0, revoked.output);
    assertNoCanary(assert, revoked.output, verifier, 'member revoke');
    assert.deepEqual(JSON.parse(revoked.stdout).members, []);
});

test('member issue refuses token output inside the mounted secrets directory', async (t) => {
    const {installation, store} = await initialized(t);
    const before = await readFile(store, 'utf8');
    const inside = join(installation, 'secrets', 'ada.token');
    const result = await runCli(['member', 'issue', 'ada', '--store', store, '--token-out', inside]);
    assert.notEqual(result.code, 0);
    await assert.rejects(stat(inside), 'a token file was written into secrets/');
    assert.equal(await readFile(store, 'utf8'), before);
});

test('member commands with a stale --revision fail and change nothing', async (t) => {
    const {installation, store} = await initialized(t);
    const credentials = join(installation, 'credentials');
    const before = JSON.parse((await runCli(['member', 'list', '--store', store, '--json'])).stdout).revision;
    assert.equal((await runCli(['member', 'issue', 'ada', '--store', store, '--token-out', join(credentials, 'a.token'), '--revision', before])).code, 0);
    const after = await readFile(store, 'utf8');
    const stale = await runCli(['member', 'issue', 'bob', '--store', store, '--token-out', join(credentials, 'b.token'), '--revision', before]);
    assert.notEqual(stale.code, 0);
    assert.match(stale.output, /revision_conflict|revision/i);
    const staleRevoke = await runCli(['member', 'revoke', 'ada', '--store', store, '--revision', before]);
    assert.notEqual(staleRevoke.code, 0);
    assert.equal(await readFile(store, 'utf8'), after);
});

test('invalid members store is reported without echo', async (t) => {
    const {store} = await initialized(t);
    const marker = canary('cli-members');
    await writeFile(store, `{"handle":"ada","tokenSha256":"${marker}"`, {mode: 0o600});
    const result = await runCli(['member', 'list', '--store', store, '--json']);
    assert.notEqual(result.code, 0);
    assertNoCanary(assert, result.output, marker, 'member list');
});

test('validate and plan reject bad config without echo', async (t) => {
    const directory = await scratch(t);
    const marker = canary('cli-config');
    const badField = join(directory, 'bad-field.json');
    await writeFile(badField, JSON.stringify({...defaultConfig('x'), secretish: marker}));
    const malformed = join(directory, 'malformed.json');
    await writeFile(malformed, `{"name": "${marker}", `);
    const badEndpoint = join(directory, 'bad-endpoint.json');
    await writeFile(badEndpoint, JSON.stringify({...defaultConfig('x'), endpoint: `https://u:${marker}@relay.example.test`}));
    for (const path of [badField, malformed, badEndpoint]) {
        for (const command of ['validate', 'plan', 'render', 'backup', 'diagnose']) {
            const args = command === 'render' ? [command, '--config', path, '--out', join(directory, `out-${Math.random()}.json`)] : [command, '--config', path, '--json'];
            const result = await runCli(args);
            assert.notEqual(result.code, 0, `${command} accepted ${path}`);
            assertNoCanary(assert, result.output, marker, `${command} output`);
        }
    }
});

test('validate/plan on a good config print no secret values', async (t) => {
    const {configPath, createToken} = await initialized(t);
    for (const command of ['validate', 'plan']) {
        for (const json of [[], ['--json']]) {
            const result = await runCli([command, '--config', configPath, ...json]);
            assert.equal(result.code, 0, result.output);
            assertNoCanary(assert, result.output, createToken, `${command} output`);
        }
    }
    const plan = JSON.parse((await runCli(['plan', '--config', configPath, '--json'])).stdout);
    assert.equal(plan.replicas, 1);
    assert.equal(plan.stateOwnership, 'single-instance');
});

test('render writes a new Compose file and refuses to overwrite', async (t) => {
    const {installation, configPath, createToken} = await initialized(t);
    const out = join(installation, 'compose.json');
    const first = await runCli(['render', '--config', configPath, '--out', out]);
    assert.equal(first.code, 0, first.output);
    const rendered = await readFile(out, 'utf8');
    assert.equal(JSON.parse(rendered).services.relay.deploy.replicas, 1);
    assertNoCanary(assert, rendered, createToken, 'rendered compose');
    const second = await runCli(['render', '--config', configPath, '--out', out]);
    assert.notEqual(second.code, 0);
    assert.equal(await readFile(out, 'utf8'), rendered);
});

test('restore refuses a non-empty destination via the CLI', async (t) => {
    const {directory} = await initialized(t);
    const destination = join(directory, 'occupied');
    await mkdir(destination);
    await writeFile(join(destination, 'rooms.sqlite'), 'existing');
    const result = await runCli(['restore', '--manifest', join(directory, 'missing.manifest.json'), '--data-directory', destination]);
    assert.notEqual(result.code, 0);
    assert.equal(await readFile(join(destination, 'rooms.sqlite'), 'utf8'), 'existing');
});

test('diagnose against a closed port fails safely and quickly', async (t) => {
    const {installation, createToken} = await initialized(t);
    // Never probe the default 8080, which may be someone else's service: use a port just released.
    const {createServer} = await import('node:net');
    const port = await new Promise((resolve) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
            const {port: free} = server.address();
            server.close(() => resolve(free));
        });
    });
    const configPath = join(installation, 'diagnose-closed.json');
    await writeFile(configPath, JSON.stringify({...defaultConfig('cli-test'), port, endpoint: `http://127.0.0.1:${port}`}));
    const started = Date.now();
    const result = await runCli(['diagnose', '--config', configPath, '--json'], {timeoutMs: 30_000});
    assert.ok(Date.now() - started < 30_000, 'diagnose is not bounded');
    assertNoCanary(assert, result.output, createToken, 'diagnose output');
    assert.ok(result.code !== null, 'diagnose was killed by the test timeout');
});
