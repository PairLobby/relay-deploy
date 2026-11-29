// Configuration contract: strict validation, unsupported deployment modes refused, and
// rejected values never echoed back in errors.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {assertNoCanary, canary, configModule, errorText, scratch} from './helpers.mjs';

const {PublicError, RUNTIME_VERSION, defaultConfig, parseConfig, planDeployment, readConfig} = await configModule();

const clone = (value) => structuredClone(value);
const BIND_STORAGE = {kind: 'local-block', persistent: true, directory: 'data'};
const bindConfig = () => ({...clone(defaultConfig('test-relay')), storage: {...BIND_STORAGE}});

function rejects(mutate, marker, base = () => clone(defaultConfig('test-relay'))) {
    const config = base();
    mutate(config);
    let thrown;
    try {
        parseConfig(config);
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, 'configuration was accepted');
    assert.ok(thrown instanceof PublicError, `expected PublicError, got ${thrown?.name}`);
    assert.match(thrown.code, /^[a-z0-9_]+$/);
    if (marker) {
        assertNoCanary(assert, errorText(thrown), marker, 'parseConfig error');
    }
    return thrown;
}

test('runtime pin is exact', () => {
    assert.equal(RUNTIME_VERSION, '0.37.0');
});

test('default configuration is valid, loopback-only and authenticated', () => {
    const config = defaultConfig('test-relay');
    assert.deepEqual(parseConfig(clone(config)), config);
    assert.equal(config.schemaVersion, 1);
    assert.equal(config.target, 'compose');
    assert.equal(config.bindAddress, '127.0.0.1');
    assert.equal(config.port, 8080);
    assert.equal(new URL(config.endpoint).hostname, '127.0.0.1');
    assert.deepEqual(config.storage, {kind: 'docker-volume', persistent: true, volume: 'data'});
    assert.equal(config.authentication.mode, 'personal-tokens');
    assert.equal(config.authentication.createTokenFile, 'secrets/create-token');
    assert.equal(config.authentication.membersFile, 'secrets/members.jsonl');
    assert.equal(config.backup.intervalSeconds, 60);
    assert.equal(config.backup.keep, 10);
    assert.equal(config.shutdownGraceSeconds, 30);
});

test('plan is single-instance with one replica and carries no secret values', () => {
    const config = defaultConfig('test-relay');
    const plan = planDeployment(config);
    assert.equal(plan.replicas, 1);
    assert.equal(plan.stateOwnership, 'single-instance');
    assert.equal(plan.target, 'compose');
    assert.equal(plan.runtimeVersion, '0.37.0');
    assert.ok(Array.isArray(plan.notices));
    assert.doesNotMatch(JSON.stringify(plan), /plm_|tokenSha256/);
});

const unsupported = {
    'unknown top-level field': (c, m) => (c.extra = m),
    'unknown nested field': (c, m) => (c.storage.note = m),
    'replicas field': (c) => (c.replicas = 2),
    'proxy trust header': (c) => (c.trustedProxyHeader = 'x-forwarded-for'),
    'proxy settings object': (c) => (c.proxy = {trust: true}),
    'cloud run target': (c) => (c.target = 'cloud-run'),
    'lambda target': (c) => (c.target = 'lambda'),
    'kubernetes target in portable release': (c) => (c.target = 'kubernetes'),
    'aws target placeholder': (c) => (c.target = 'aws'),
    'gcp target placeholder': (c) => (c.target = 'gcp'),
    'azure target placeholder': (c) => (c.target = 'azure'),
    'cloudflare target placeholder': (c) => (c.target = 'cloudflare'),
    'schema version 2': (c) => (c.schemaVersion = 2),
    'other runtime version': (c) => (c.runtimeVersion = '0.36.2'),
    'anonymous authentication': (c) => (c.authentication = {mode: 'anonymous'}),
    'team token authentication': (c) => (c.authentication.mode = 'team-token'),
    'network storage kind': (c) => (c.storage.kind = 'nfs'),
    'ephemeral storage kind': (c) => (c.storage.kind = 'tmpfs'),
    'unattested persistence': (c) => (c.storage.persistent = false),
    'volume missing': (c) => delete c.storage.volume,
    'empty volume name': (c) => (c.storage.volume = ''),
    'volume name with slash': (c) => (c.storage.volume = 'a/b'),
    'volume name traversal': (c) => (c.storage.volume = '..'),
    'volume name interpolation': (c) => (c.storage.volume = '${HOME}'),
    'volume name with whitespace': (c, m) => (c.storage.volume = `data ${m}`),
    'volume driver options': (c) => (c.storage.driverOpts = {type: 'nfs', o: 'addr=10.0.0.1'}),
    'volume driver': (c) => (c.storage.driver = 'rexray'),
    'docker-volume with a directory': (c) => (c.storage.directory = 'data'),
    'docker-volume kind with only a directory': (c) => (c.storage = {kind: 'docker-volume', persistent: true, directory: 'data'}),
    'local-block kind with only a volume': (c) => (c.storage = {kind: 'local-block', persistent: true, volume: 'data'}),
    'nested traversal': (c) => (c.backup.directory = 'backups/../../x'),
    'absolute backup path': (c) => (c.backup.directory = '/var/backups'),
    'NUL in path': (c) => (c.authentication.membersFile = 'secrets/members\0.jsonl'),
    'interpolation in path': (c) => (c.authentication.membersFile = 'secrets/${HOME}.jsonl'),
    'interpolation in name': (c) => (c.name = 'relay-${USER}'),
    'credentials in endpoint': (c, m) => (c.endpoint = `https://user:${m}@relay.example.test`),
    'query in endpoint': (c, m) => (c.endpoint = `https://relay.example.test/?token=${m}`),
    'fragment in endpoint': (c, m) => (c.endpoint = `https://relay.example.test/#${m}`),
    'path in endpoint': (c) => (c.endpoint = 'https://relay.example.test/relay'),
    'non-loopback http endpoint': (c) => (c.endpoint = 'http://relay.example.test'),
    'non-http endpoint': (c) => (c.endpoint = 'ftp://127.0.0.1'),
    'unsupported bind address': (c) => (c.bindAddress = '10.0.0.1'),
    'port zero': (c) => (c.port = 0),
    'port too large': (c) => (c.port = 70000),
    'fractional port': (c) => (c.port = 8080.5),
    'string port': (c) => (c.port = '8080'),
    'zero retained backups': (c) => (c.backup.keep = 0),
    'negative interval': (c) => (c.backup.intervalSeconds = -1),
    'secret value inline': (c, m) => (c.authentication.createToken = m),
};

for (const [name, mutate] of Object.entries(unsupported)) {
    test(`refuses ${name} without echoing input`, () => {
        const marker = canary('config');
        rejects((config) => mutate(config, marker), marker);
    });
}

const unsupportedBind = {
    'unattested bind persistence': (c) => (c.storage.persistent = false),
    'absolute data path': (c) => (c.storage.directory = '/var/lib/pairlobby'),
    'parent traversal': (c) => (c.storage.directory = '../elsewhere'),
    'bind with a volume too': (c) => (c.storage.volume = 'data'),
    'data equals backups': (c) => (c.backup.directory = c.storage.directory),
    'data inside secrets': (c) => (c.storage.directory = 'secrets/data'),
    'interpolation in data path': (c) => (c.storage.directory = 'data-${X}'),
};

for (const [name, mutate] of Object.entries(unsupportedBind)) {
    test(`bind profile refuses ${name} without echoing input`, () => {
        const marker = canary('bind');
        rejects((config) => mutate(config, marker), marker, bindConfig);
    });
}

test('explicit local-block bind profile remains valid', () => {
    const config = bindConfig();
    assert.deepEqual(parseConfig(clone(config)).storage, BIND_STORAGE);
});

test('a custom Docker volume name is accepted', () => {
    const config = clone(defaultConfig('test-relay'));
    config.storage.volume = 'rooms-2';
    assert.equal(parseConfig(config).storage.volume, 'rooms-2');
});

test('refuses non-object input with fixed errors', () => {
    for (const input of [null, undefined, 42, 'compose', [], [defaultConfig('x')]]) {
        assert.throws(() => parseConfig(input), (error) => error instanceof PublicError);
    }
});

test('host ports 8790/8791 are not a product restriction', () => {
    for (const port of [8790, 8791]) {
        const config = clone(defaultConfig('test-relay'));
        config.port = port;
        config.endpoint = `http://127.0.0.1:${port}`;
        assert.equal(parseConfig(config).port, port);
    }
});

test('https endpoint for an operator-managed ingress is accepted', () => {
    const config = clone(defaultConfig('test-relay'));
    config.endpoint = 'https://relay.example.test';
    assert.equal(parseConfig(config).endpoint.replace(/\/$/, ''), 'https://relay.example.test');
});

test('readConfig: malformed JSON gives a fixed safe error', async (t) => {
    const directory = await scratch(t);
    const marker = canary('json');
    const path = join(directory, 'relay.json');
    await writeFile(path, `{"schemaVersion": 1, "name": "${marker}", oops`);
    await assert.rejects(readConfig(path), (error) => {
        assert.ok(error instanceof PublicError);
        assertNoCanary(assert, errorText(error), marker, 'readConfig error');
        return true;
    });
});

test('readConfig: valid files round-trip in both storage modes', async (t) => {
    const directory = await scratch(t);
    for (const [name, config] of [['volume.json', defaultConfig('test-relay')], ['bind.json', bindConfig()]]) {
        const path = join(directory, name);
        await writeFile(path, JSON.stringify(config));
        assert.deepEqual(await readConfig(path), config);
    }
});
