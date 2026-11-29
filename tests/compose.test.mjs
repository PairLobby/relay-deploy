// Compose rendering: single replica, hardened relay, default Docker named-volume data with a
// one-shot storage-init, explicit bind profile, directory-level read-only secrets mount, no
// secret values, and operator strings escaped against interpolation.
import assert from 'node:assert/strict';
import test from 'node:test';
import {composeModule, configModule} from './helpers.mjs';

const {configurationFingerprint, defaultConfig, PublicError} = await configModule();
const {COMPOSE_IMAGE, renderCompose} = await composeModule();

const render = (config) => JSON.parse(renderCompose(config));
const relayOf = (config) => render(config).services.relay;
const bindConfig = (name = 'test-relay') => ({...defaultConfig(name), storage: {kind: 'local-block', persistent: true, directory: 'data'}});
const USER_PATTERN = /^\$\{RELAY_UID:\?[^}]*\}:\$\{RELAY_GID:\?[^}]*\}$/;

test('default storage is a Docker named volume', () => {
    assert.deepEqual(defaultConfig('test-relay').storage, {kind: 'docker-volume', persistent: true, volume: 'data'});
});

test('renders one hardened non-root relay plus a one-shot storage-init', () => {
    const document = render(defaultConfig('test-relay'));
    assert.deepEqual(Object.keys(document.services).sort(), ['relay', 'storage-init']);
    const relay = document.services.relay;
    assert.equal(relay.image, COMPOSE_IMAGE);
    assert.equal(COMPOSE_IMAGE, 'pairlobby-relay:0.1.0');
    assert.equal(relay.deploy.replicas, 1);
    assert.equal(relay.read_only, true);
    assert.equal(relay.init, true);
    assert.match(relay.user, USER_PATTERN);
    assert.deepEqual(relay.cap_drop, ['ALL']);
    assert.ok(!('cap_add' in relay), 'relay gains capabilities');
    assert.ok(relay.security_opt.includes('no-new-privileges:true'));
    assert.equal(relay.stop_signal, 'SIGTERM');
    assert.equal(relay.stop_grace_period, '30s');
    assert.deepEqual(relay.depends_on, {'storage-init': {condition: 'service_completed_successfully'}});
    assert.ok(!('scale' in relay));
    assert.ok(!('command' in relay) && !('entrypoint' in relay), 'relay must use the image entrypoint');
});

test('named data volume: local driver, deployment-scoped name, no driver options', () => {
    const document = render(defaultConfig('test-relay'));
    assert.deepEqual(Object.keys(document.volumes), ['state']);
    assert.deepEqual(document.volumes.state, {driver: 'local', name: 'test-relay-data'});
    const config = defaultConfig('other');
    config.storage.volume = 'rooms';
    assert.equal(render(config).volumes.state.name, 'other-rooms');
});

test('relay mounts the state volume at /data, backups and secrets as host binds', () => {
    const {volumes} = relayOf(defaultConfig('test-relay'));
    const byTarget = Object.fromEntries(volumes.map((volume) => [volume.target, volume]));
    assert.deepEqual(byTarget['/data'], {type: 'volume', source: 'state', target: '/data', read_only: false, volume: {nocopy: true}});
    assert.equal(byTarget['/backups'].type, 'bind');
    assert.equal(byTarget['/backups'].source, './backups');
    assert.equal(byTarget['/backups'].read_only, false);
    assert.equal(byTarget['/run/pairlobby-secrets'].type, 'bind');
    assert.equal(byTarget['/run/pairlobby-secrets'].source, './secrets');
    assert.equal(byTarget['/run/pairlobby-secrets'].read_only, true);
    for (const target of ['/backups', '/run/pairlobby-secrets']) {
        assert.equal(byTarget[target].bind.create_host_path, false, `${target} would be created silently`);
    }
    assert.equal(byTarget['/tmp'].type, 'tmpfs');
    assert.deepEqual(Object.keys(byTarget).sort(), ['/backups', '/data', '/run/pairlobby-secrets', '/tmp']);
    for (const volume of volumes) {
        assert.ok(!/members\.jsonl|create-token/.test(volume.source ?? ''), 'an individual secret file is mounted');
    }
});

test('storage-init: same image, root with only CHOWN/DAC_OVERRIDE/FOWNER, only the state volume, no network', () => {
    const init = render(defaultConfig('test-relay')).services['storage-init'];
    assert.equal(init.image, COMPOSE_IMAGE);
    assert.equal(init.pull_policy, 'never');
    assert.equal(init.user, '0:0');
    assert.equal(init.read_only, true);
    assert.equal(init.restart, 'no');
    assert.equal(init.network_mode, 'none');
    assert.deepEqual(init.cap_drop, ['ALL']);
    assert.deepEqual([...init.cap_add].sort(), ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']);
    assert.ok(init.security_opt.includes('no-new-privileges:true'));
    assert.deepEqual(init.entrypoint, ['node', '/app/dist/packaging/container/src/storage-init.js']);
    assert.deepEqual(init.volumes, [{type: 'volume', source: 'state', target: '/data', read_only: false, volume: {nocopy: true}}]);
    assert.deepEqual(Object.keys(init.environment).sort(), ['RELAY_GID', 'RELAY_UID']);
    assert.match(`${init.environment.RELAY_UID}:${init.environment.RELAY_GID}`, USER_PATTERN);
    for (const key of ['ports', 'depends_on', 'healthcheck', 'privileged']) {
        assert.ok(!(key in init), `storage-init has ${key}`);
    }
});

test('bind profile keeps an explicit data directory and has no storage-init or named volume', () => {
    const document = render(bindConfig());
    assert.deepEqual(Object.keys(document.services), ['relay']);
    assert.ok(!('volumes' in document));
    const relay = document.services.relay;
    assert.ok(!('depends_on' in relay));
    const data = relay.volumes.find((volume) => volume.target === '/data');
    assert.deepEqual(data, {type: 'bind', source: './data', target: '/data', read_only: false, bind: {create_host_path: false}});
    assert.equal(relay.labels['com.pairlobby.storage'], 'local-block');
    assert.equal(render(defaultConfig('test-relay')).services.relay.labels['com.pairlobby.storage'], 'docker-volume');
});

test('publishes bindAddress:port to container port 8080', () => {
    const config = defaultConfig('test-relay');
    config.port = 18555;
    config.endpoint = 'http://127.0.0.1:18555';
    const [port, ...rest] = relayOf(config).ports;
    assert.deepEqual(rest, []);
    assert.equal(port.target, 8080);
    assert.equal(port.published, '18555');
    assert.equal(port.host_ip, '127.0.0.1');
});

test('environment carries only non-secret settings and file names', () => {
    for (const config of [defaultConfig('test-relay'), bindConfig()]) {
        const relay = relayOf(config);
        const {environment} = relay;
        assert.equal(environment.PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME, 'create-token');
        assert.equal(environment.PAIRLOBBY_DEPLOY_MEMBERS_NAME, 'members.jsonl');
        assert.equal(environment.PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS, '60');
        assert.equal(environment.PAIRLOBBY_DEPLOY_BACKUP_KEEP, '10');
        assert.equal(environment.PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS, '30');
        for (const forbidden of ['PAIRLOBBY_CREATE_TOKEN', 'PAIRLOBBY_TRUSTED_PROXY_HEADER', 'PAIRLOBBY_PROXY_IS_ACCESS_GATE', 'PAIRLOBBY_BACKUP', 'PAIRLOBBY_TEAM_TOKEN_LOGIN']) {
            assert.ok(!(forbidden in environment), `${forbidden} is rendered`);
        }
        assert.ok(!('env_file' in relay));
    }
});

test('healthcheck uses readiness, not process liveness', () => {
    const {healthcheck} = relayOf(defaultConfig('test-relay'));
    assert.deepEqual(healthcheck.test, ['CMD', 'node', '/app/dist/packaging/container/src/healthcheck.js']);
});

test('no operator string introduces Compose interpolation', () => {
    for (const config of [defaultConfig('test-relay'), bindConfig()]) {
        const document = render(config);
        delete document.services.relay.user;
        if (document.services['storage-init']) {
            delete document.services['storage-init'].environment;
        }
        const text = JSON.stringify(document).replaceAll('$$', '');
        assert.ok(!text.includes('$'), 'unescaped interpolation in rendered document');
    }
});

test('https endpoint is passed as an origin', () => {
    const config = defaultConfig('test-relay');
    config.endpoint = 'https://relay.example.test';
    assert.equal(relayOf(config).environment.PAIRLOBBY_PUBLIC_URL, 'https://relay.example.test');
});

test('refuses secret files in different directories', () => {
    const config = defaultConfig('test-relay');
    config.authentication.createTokenFile = 'other/create-token';
    assert.throws(() => renderCompose(config), (error) => error instanceof PublicError);
});

test('refuses secrets at the installation root (would mount everything)', () => {
    const config = defaultConfig('test-relay');
    config.authentication.createTokenFile = 'create-token';
    config.authentication.membersFile = 'members.jsonl';
    assert.throws(() => renderCompose(config), (error) => error instanceof PublicError);
});

test('refuses overlapping backup and secrets directories (both modes)', () => {
    for (const make of [() => defaultConfig('test-relay'), () => bindConfig()]) {
        const config = make();
        config.backup.directory = 'secrets/backups';
        assert.throws(() => renderCompose(config), (error) => error instanceof PublicError);
    }
});

test('bind profile refuses overlapping data, backup and secrets directories', () => {
    for (const mutate of [
        (c) => (c.backup.directory = c.storage.directory),
        (c) => (c.backup.directory = `${c.storage.directory}/backups`),
        (c) => (c.storage.directory = 'secrets'),
    ]) {
        const config = bindConfig();
        mutate(config);
        assert.throws(() => renderCompose(config), (error) => error instanceof PublicError);
    }
});

test('relay carries the configuration fingerprint label, which tracks the config', () => {
    for (const config of [defaultConfig('test-relay'), bindConfig()]) {
        const label = relayOf(config).labels['com.pairlobby.config-sha256'];
        assert.match(label, /^[0-9a-f]{64}$/);
        assert.equal(label, configurationFingerprint(config));
    }
    const changed = defaultConfig('test-relay');
    changed.storage.volume = 'other';
    assert.notEqual(relayOf(changed).labels['com.pairlobby.config-sha256'], relayOf(defaultConfig('test-relay')).labels['com.pairlobby.config-sha256']);
    assert.notEqual(relayOf(bindConfig()).labels['com.pairlobby.config-sha256'], relayOf(defaultConfig('test-relay')).labels['com.pairlobby.config-sha256']);
    assert.ok(!('com.pairlobby.config-sha256' in render(defaultConfig('test-relay')).services['storage-init'].labels));
});

test('rendering is deterministic', () => {
    assert.equal(renderCompose(defaultConfig('test-relay')), renderCompose(defaultConfig('test-relay')));
    assert.equal(renderCompose(bindConfig()), renderCompose(bindConfig()));
});
