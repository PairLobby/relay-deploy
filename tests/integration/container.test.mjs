// Container + Compose lifecycle against a disposable installation using the default Docker
// named-volume data profile. Builds a uniquely tagged test image (never the operator's
// pairlobby-relay:0.1.0 tag), uses ephemeral host ports, and removes every container, image
// and volume it created: cleanup runs LIFO and ends with `down --volumes` for this test
// project only. Skips (reported) when Docker is unavailable.
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join} from 'node:path';
import test from 'node:test';
import {PairLobbyClient} from '@pairlobby/client';
import {checkRelay} from '@pairlobby/local-server';
import {cleanup, FORBIDDEN_PORTS, ROOT, accountHandle, run, runCli, scratch, waitFor} from '../helpers.mjs';

const docker = await run('docker', ['version', '--format', '{{.Server.Version}}'], {timeoutMs: 20_000});
const dockerAvailable = docker.code === 0;
const suffix = randomBytes(4).toString('hex');
const IMAGE = `pairlobby-relay-test:${suffix}`;
console.log(`Disposable integration image: ${IMAGE}`);

async function freePort() {
    for (;;) {
        const port = await new Promise((resolve) => {
            const server = createServer();
            server.listen(0, '127.0.0.1', () => {
                const {port: chosen} = server.address();
                server.close(() => resolve(chosen));
            });
        });
        if (!FORBIDDEN_PORTS.has(port)) {
            return port;
        }
    }
}

async function inspect(container, format) {
    const result = await run('docker', ['inspect', '--format', format, container], {timeoutMs: 20_000});
    return result.code === 0 ? result.stdout.trim() : null;
}

test('container lifecycle (named-volume data)', {skip: dockerAvailable ? false : 'docker is not available'}, async (t) => {
    const built = await run('docker', ['build', '-f', 'packaging/container/Dockerfile', '-t', IMAGE, '.'], {cwd: ROOT, timeoutMs: 900_000});
    assert.equal(built.code, 0, built.output.slice(-4000));
    cleanup(t, () => run('docker', ['image', 'rm', '-f', IMAGE]));

    const directory = await scratch(t, 'relay-deploy-it-');
    const installation = join(directory, 'install');
    const port = await freePort();
    assert.equal((await runCli(['init', '--directory', installation, '--name', `it-${suffix}`])).code, 0);
    const configPath = join(installation, 'relay-deploy.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.storage.kind, 'docker-volume', 'init no longer defaults to a named volume');
    config.port = port;
    config.endpoint = `http://127.0.0.1:${port}`;
    config.backup.intervalSeconds = 3600;
    config.shutdownGraceSeconds = 20;
    await writeFile(configPath, JSON.stringify(config, null, 2));
    const store = join(installation, config.authentication.membersFile);
    const tokenOut = join(installation, 'credentials', 'tester.token');
    assert.equal((await runCli(['member', 'issue', 'tester', '--store', store, '--token-out', tokenOut])).code, 0);
    const memberToken = (await readFile(tokenOut, 'utf8')).trim();
    const createToken = (await readFile(join(installation, config.authentication.createTokenFile), 'utf8')).trim();

    const composePath = join(installation, 'compose.json');
    assert.equal((await runCli(['render', '--config', configPath, '--out', composePath])).code, 0);
    const document = JSON.parse(await readFile(composePath, 'utf8'));
    for (const service of Object.values(document.services)) {
        service.image = IMAGE;
    }
    const volumeName = document.volumes.state.name;
    assert.equal(volumeName, `${config.name}-${config.storage.volume}`);
    const testCompose = join(installation, 'compose.test.json');
    await writeFile(testCompose, JSON.stringify(document));
    const project = config.name;
    // RELAY_UID/RELAY_GID come from the .env that init wrote; the test's own environment
    // cannot mask a missing or wrong .env.
    const dotenv = await readFile(join(installation, '.env'), 'utf8');
    assert.match(dotenv, new RegExp(`^RELAY_UID=${process.getuid()}$`, 'm'));
    assert.match(dotenv, new RegExp(`^RELAY_GID=${process.getgid()}$`, 'm'));
    const baseEnv = {...process.env};
    delete baseEnv.RELAY_UID;
    delete baseEnv.RELAY_GID;
    const compose = (...args) => run('docker', ['compose', '--project-directory', installation, '-f', testCompose, '-p', project, ...args], {cwd: installation, baseEnv, timeoutMs: 180_000});
    // LIFO: `down --volumes` (this project only) runs first, then the explicit removal of every
    // volume this test created, then the image. The explicit step also covers a volume left
    // behind if `down` fails or a probe container still held it.
    const testVolumes = new Set([volumeName]);
    cleanup(t, async () => {
        for (const volume of testVolumes) {
            await run('docker', ['volume', 'rm', '-f', volume]);
        }
    });
    cleanup(t, () => compose('down', '--volumes', '--remove-orphans', '--timeout', '25'));

    const rendered = await compose('config', '--format', 'json');
    assert.equal(rendered.code, 0, rendered.output);
    assert.ok(!rendered.stdout.includes(createToken) && !rendered.stdout.includes(memberToken), 'compose config shows a secret');
    const resolved = JSON.parse(rendered.stdout);
    assert.equal(resolved.services.relay.image, IMAGE);
    assert.equal(resolved.services['storage-init'].image, IMAGE);
    assert.equal(resolved.volumes.state.name, volumeName);
    assert.match(resolved.services.relay.labels['com.pairlobby.config-sha256'], /^[0-9a-f]{64}$/);

    const relayUrl = `http://127.0.0.1:${port}`;
    const containerId = async (service = 'relay') => (await compose('ps', '--all', '-q', service)).stdout.trim();
    const healthy = async () => waitFor(async () => (await inspect(await containerId(), '{{.State.Health.Status}}')) === 'healthy', {timeoutMs: 90_000, intervalMs: 1000});

    // A real room and message, kept for the whole lifecycle and read back after each restart.
    const retained = {roomId: '', credential: '', text: `retained ${randomUUID()}`};
    const readRetained = async () => {
        const client = new PairLobbyClient(relayUrl, memberToken);
        const {events} = await client.readEvents(retained.roomId, retained.credential, 0);
        return events.some((event) => event.type === 'message' && event.payload?.text === retained.text);
    };

    await t.test('storage-init prepares the volume; relay starts healthy with personal-token login only', async () => {
        const up = await compose('up', '-d');
        assert.equal(up.code, 0, up.output);
        await healthy();
        const init = await containerId('storage-init');
        assert.ok(init, 'storage-init did not run');
        assert.equal(await inspect(init, '{{.State.ExitCode}}'), '0');
        assert.equal(await accountHandle(relayUrl, memberToken), 'tester');
        assert.equal(await accountHandle(relayUrl, createToken), null);
        assert.equal(await inspect(await containerId(), '{{index .Config.Labels "com.pairlobby.config-sha256"}}'), resolved.services.relay.labels['com.pairlobby.config-sha256']);
        const steps = await checkRelay(relayUrl, {createToken});
        assert.ok(steps.every((step) => step.ok), JSON.stringify(steps.filter((s) => !s.ok).map((s) => s.name)));
        const logs = await compose('logs', '--no-color');
        assert.ok(!logs.output.includes(createToken) && !logs.output.includes(memberToken), 'container logs show a secret');
    });

    await t.test('a member creates a room and a message that the relay retains', async () => {
        const client = new PairLobbyClient(relayUrl, memberToken);
        const created = await client.createRoom(`retained-${suffix}`, {displayName: 'tester', kind: 'human'});
        retained.roomId = created.roomId;
        retained.credential = created.participantCredential;
        await client.send(retained.roomId, retained.credential, {type: 'message', payload: {text: retained.text}, idempotencyKey: randomUUID()});
        assert.ok(await readRetained(), 'message not readable right after sending');
    });

    await t.test('host CLI performs live backup inside the container namespace', async () => {
        const result = await runCli(['backup', '--config', configPath, '--compose-file', testCompose, '--json']);
        assert.equal(result.code, 0, result.output);
        const backup = JSON.parse(result.stdout);
        assert.ok((await stat(backup.manifest)).isFile());
        assert.ok((await stat(backup.database)).size > 0);
    });

    await t.test('relay runs read-only, non-root, all capabilities dropped; storage-init only the agreed ones', async () => {
        const id = await containerId();
        assert.equal(await inspect(id, '{{.HostConfig.ReadonlyRootfs}}'), 'true');
        assert.equal(await inspect(id, '{{.Config.User}}'), `${process.getuid()}:${process.getgid()}`);
        assert.match(await inspect(id, '{{json .HostConfig.SecurityOpt}}'), /no-new-privileges/);
        assert.match(await inspect(id, '{{json .HostConfig.CapDrop}}'), /ALL/);
        assert.ok(['null', '[]'].includes(await inspect(id, '{{json .HostConfig.CapAdd}}')), 'relay was granted capabilities');
        const init = await containerId('storage-init');
        assert.deepEqual(JSON.parse(await inspect(init, '{{json .HostConfig.CapAdd}}')).map((cap) => cap.replace(/^CAP_/, '')).sort(), ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']);
        assert.equal(await inspect(init, '{{.HostConfig.ReadonlyRootfs}}'), 'true');
        assert.equal(await inspect(init, '{{.HostConfig.NetworkMode}}'), 'none');
    });

    await t.test('a second relay on the same named volume is refused by the lock', async (caseContext) => {
        const name = `pairlobby-second-${suffix}`;
        // Registered before the container starts, so a hung or surviving probe is always removed.
        cleanup(caseContext, () => run('docker', ['rm', '-f', name]));
        const second = await run('docker', ['run', '--name', name, '--init', '--read-only', '--user', `${process.getuid()}:${process.getgid()}`,
            '--mount', `type=volume,source=${volumeName},target=/data,volume-nocopy`,
            '--mount', `type=bind,source=${join(installation, config.backup.directory)},target=/backups`,
            '--mount', `type=bind,source=${join(installation, 'secrets')},target=/run/pairlobby-secrets,readonly`,
            '--mount', 'type=tmpfs,target=/tmp',
            '-e', `PAIRLOBBY_PUBLIC_URL=${relayUrl}`, '-e', 'PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME=create-token', '-e', 'PAIRLOBBY_DEPLOY_MEMBERS_NAME=members.jsonl',
            '-e', 'PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS=3600', '-e', 'PAIRLOBBY_DEPLOY_BACKUP_KEEP=3', '-e', 'PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS=10',
            IMAGE], {timeoutMs: 60_000});
        assert.equal(second.code, 75, second.output);
        assert.match(second.output, /data_locked/);
        assert.ok(await readRetained(), 'the refused second relay disturbed the running one');
    });

    await t.test('refuses to start without mounted storage', async (caseContext) => {
        const name = `pairlobby-bare-${suffix}`;
        cleanup(caseContext, () => run('docker', ['rm', '-f', name]));
        const bare = await run('docker', ['run', '--name', name, '--init', '--read-only', IMAGE], {timeoutMs: 60_000});
        assert.notEqual(bare.code, 0);
        assert.match(bare.output, /storage_not_mounted|data_not_writable/);
    });

    await t.test('SIGTERM drains, writes a final manifest backup and exits 0 within the grace', async () => {
        const id = await containerId();
        const before = (await readdir(join(installation, config.backup.directory))).filter((n) => /manifest/i.test(n)).length;
        const started = Date.now();
        const stopped = await compose('stop', '--timeout', String(config.shutdownGraceSeconds));
        assert.equal(stopped.code, 0, stopped.output);
        assert.ok(Date.now() - started < config.shutdownGraceSeconds * 1000 + 5000);
        assert.equal(await inspect(id, '{{.State.ExitCode}}'), '0');
        const after = (await readdir(join(installation, config.backup.directory))).filter((n) => /manifest/i.test(n)).length;
        assert.ok(after > before, 'no final backup manifest');
    });

    await t.test('down (keeping volumes) and up again retains the room and message', async () => {
        const down = await compose('down', '--remove-orphans', '--timeout', '25');
        assert.equal(down.code, 0, down.output);
        assert.equal((await run('docker', ['volume', 'inspect', volumeName])).code, 0, 'down removed the data volume');
        const up = await compose('up', '-d');
        assert.equal(up.code, 0, up.output);
        await healthy();
        assert.ok(await readRetained(), 'room/message lost across container recreation');
        assert.equal(await accountHandle(relayUrl, memberToken), 'tester');
    });

    await t.test('a killed relay releases the lock; a replacement recovers the retained data', async () => {
        const id = await containerId();
        assert.equal((await run('docker', ['kill', '--signal', 'KILL', id])).code, 0);
        const up = await compose('up', '-d', '--force-recreate');
        assert.equal(up.code, 0, up.output);
        await healthy();
        assert.ok(await readRetained(), 'room/message lost after a crash');
    });

    await t.test('restore into a fresh named volume preserves retained history', async () => {
        const snapshot = await runCli(['backup', '--config', configPath, '--compose-file', testCompose, '--json']);
        assert.equal(snapshot.code, 0, snapshot.output);
        const manifest = JSON.parse(snapshot.stdout).manifest;
        const premature = await runCli(['restore', '--config', configPath, '--compose-file', testCompose, '--manifest', manifest]);
        assert.notEqual(premature.code, 0, 'restore must refuse a running relay');
        assert.equal((await compose('stop', '--timeout', '25')).code, 0);
        const offline = await runCli(['backup', '--config', configPath, '--compose-file', testCompose, '--offline', '--json']);
        assert.equal(offline.code, 0, offline.output);
        const next = {...config, storage: {kind: 'docker-volume', persistent: true, volume: 'restored'}};
        await writeFile(configPath, JSON.stringify(next));
        const nextCompose = join(installation, 'compose.restored.json');
        assert.equal((await runCli(['render', '--config', configPath, '--out', nextCompose])).code, 0);
        const plan = JSON.parse(await readFile(nextCompose, 'utf8'));
        for (const service of Object.values(plan.services)) service.image = IMAGE;
        await writeFile(nextCompose, JSON.stringify(plan));
        testVolumes.add(plan.volumes.state.name);
        const restored = await runCli(['restore', '--config', configPath, '--compose-file', nextCompose, '--manifest', manifest, '--json'], {timeoutMs: 120_000});
        assert.equal(restored.code, 0, restored.output);
        const up = await run('docker', ['compose', '--project-directory', installation, '-f', nextCompose, '-p', project, 'up', '-d'], {cwd: installation, baseEnv, timeoutMs: 180_000});
        assert.equal(up.code, 0, up.output);
        await healthy();
        assert.ok(await readRetained(), 'restore did not retain the original room/message');
    });

    await t.test('member revoked on the host is refused by the running container', async () => {
        const revoked = await runCli(['member', 'revoke', 'tester', '--store', store]);
        assert.equal(revoked.code, 0, revoked.output);
        await compose('kill', '--signal', 'SIGHUP', 'relay');
        await waitFor(async () => (await accountHandle(relayUrl, memberToken)) === null, {timeoutMs: 90_000, intervalMs: 1000});
    });
});
