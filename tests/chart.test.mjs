// Standalone Kubernetes chart: schema/template guards for the single-writer contract, the
// rendered pod against the container's env/file contract, and the secret materializer helper.
// Helm tests need a helm binary (HELM env or PATH) and the `yaml` dev dependency; each group
// reports a skip, rather than passing, when a prerequisite is missing.
import assert from 'node:assert/strict';
import {chmod, lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {issueMemberToken} from '@pairlobby/local-server';
import {DIST, ROOT, assertNoCanary, canary, cleanup, errorText, run, scratch} from './helpers.mjs';

const CHART = join(ROOT, 'charts', 'pairlobby');
const HELM = process.env.HELM || 'helm';
const helmVersion = await run(HELM, ['version', '--short'], {timeoutMs: 20_000});
const helmAvailable = helmVersion.code === 0;
let YAML = null;
try {
    YAML = await import('yaml');
} catch {
    YAML = null;
}
const helmSkip = !helmAvailable ? 'helm is not available (set HELM)' : !YAML ? 'the yaml dev dependency is not installed' : false;

const REQUIRED = ['--set', 'endpoint=https://relay.example.test', '--set', 'existingSecret.name=relay-credentials', '--set', 'persistence.attestPersistentBlockStorage=true'];

async function template(args = [], {required = true} = {}) {
    return run(HELM, ['template', 'test', CHART, '--namespace', 'relay-test', ...(required ? REQUIRED : []), ...args], {timeoutMs: 60_000});
}

async function rendered(args = []) {
    const result = await template(args);
    assert.equal(result.code, 0, result.stderr);
    const documents = YAML.parseAllDocuments(result.stdout).map((doc) => doc.toJS()).filter(Boolean);
    return {text: result.stdout, documents, byKind: (kind) => documents.filter((doc) => doc.kind === kind)};
}

const deploymentOf = async (args) => {
    const output = await rendered(args);
    const [deployment, ...others] = output.byKind('Deployment');
    assert.equal(others.length, 0);
    return {output, deployment, pod: deployment.spec.template.spec};
};
const container = (pod, name) => pod.containers.find((c) => c.name === name);

test('chart', {skip: helmSkip}, async (t) => {
    await t.test('lints with the required values', async () => {
        const result = await run(HELM, ['lint', CHART, ...REQUIRED], {timeoutMs: 60_000});
        assert.equal(result.code, 0, result.output);
    });

    await t.test('refuses to render without an explicit endpoint, secret reference and storage attestation', async () => {
        assert.notEqual((await template([], {required: false})).code, 0);
        assert.notEqual((await template(['--set', 'existingSecret.name=x', '--set', 'persistence.attestPersistentBlockStorage=true'], {required: false})).code, 0);
        assert.notEqual((await template(['--set', 'endpoint=https://relay.example.test', '--set', 'persistence.attestPersistentBlockStorage=true'], {required: false})).code, 0);
        assert.notEqual((await template(['--set', 'endpoint=https://relay.example.test', '--set', 'existingSecret.name=x'], {required: false})).code, 0);
    });

    const refused = {
        'replicas=2': ['--set', 'replicas=2'],
        'replicas=0': ['--set', 'replicas=0'],
        'unknown top-level key': ['--set', 'autoscaling.enabled=true'],
        'unknown nested key': ['--set', 'persistence.data.nfs=true'],
        'non-loopback http endpoint': ['--set', 'endpoint=http://relay.example.test'],
        'endpoint with path': ['--set', 'endpoint=https://relay.example.test/x'],
        'endpoint with credentials': ['--set', 'endpoint=https://u:p@relay.example.test'],
        'ReadWriteMany': ['--set', 'persistence.accessMode=ReadWriteMany'],
        'LoadBalancer service': ['--set', 'service.type=LoadBalancer'],
        'inline secret value': ['--set', 'existingSecret.createToken=abc'],
        'secret key traversal': ['--set', 'existingSecret.membersKey=../x'],
        'grace too short': ['--set', 'shutdownGraceSeconds=1'],
        'root user': ['--set', 'securityContext.runAsUser=0'],
        'bad digest': ['--set', 'image.digest=latest'],
    };
    for (const [name, args] of Object.entries(refused)) {
        await t.test(`refuses ${name}`, async () => {
            const result = await template(args);
            assert.notEqual(result.code, 0, `rendered with ${name}`);
        });
    }

    await t.test('template guard refuses replicas!=1 even with schema validation skipped', async () => {
        const result = await template(['--skip-schema-validation', '--set', 'replicas=3']);
        assert.notEqual(result.code, 0);
        if (!/unknown flag/i.test(result.stderr)) {
            assert.match(result.stderr, /replicas must be 1/);
        }
    });

    await t.test('one Recreate Deployment with one replica; no HPA, Ingress, Secret or StatefulSet', async () => {
        const {output, deployment} = await deploymentOf();
        assert.equal(deployment.spec.replicas, 1);
        assert.deepEqual(deployment.spec.strategy, {type: 'Recreate'});
        for (const kind of ['HorizontalPodAutoscaler', 'Ingress', 'Secret', 'StatefulSet', 'PodDisruptionBudget', 'ConfigMap']) {
            assert.equal(output.byKind(kind).length, 0, `${kind} rendered`);
        }
        assert.deepEqual(output.documents.map((doc) => doc.kind).sort(), ['Deployment', 'PersistentVolumeClaim', 'PersistentVolumeClaim', 'Service']);
    });

    await t.test('grace period matches shutdownGraceSeconds and the container env', async () => {
        const {pod} = await deploymentOf(['--set', 'shutdownGraceSeconds=45']);
        assert.equal(pod.terminationGracePeriodSeconds, 45);
        const relay = container(pod, 'relay');
        const env = Object.fromEntries(relay.env.map(({name, value}) => [name, value]));
        assert.deepEqual(env, {
            PAIRLOBBY_PUBLIC_URL: 'https://relay.example.test',
            PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME: 'create-token',
            PAIRLOBBY_DEPLOY_MEMBERS_NAME: 'members.jsonl',
            PAIRLOBBY_DEPLOY_BACKUP_INTERVAL_SECONDS: '60',
            PAIRLOBBY_DEPLOY_BACKUP_KEEP: '10',
            PAIRLOBBY_DEPLOY_SHUTDOWN_GRACE_SECONDS: '45',
        });
        assert.ok(relay.env.every((entry) => !('valueFrom' in entry)), 'relay env reads a Secret');
        assert.equal(relay.command, undefined, 'relay must use the image entrypoint (flock wrapper)');
        assert.equal(relay.args, undefined);
    });

    await t.test('readiness uses the loopback healthcheck; liveness uses /health on 8080', async () => {
        const {pod} = await deploymentOf();
        const relay = container(pod, 'relay');
        const healthcheck = ['node', '/app/dist/packaging/container/src/healthcheck.js'];
        assert.deepEqual(relay.readinessProbe.exec.command, healthcheck);
        assert.deepEqual(relay.startupProbe.exec.command, healthcheck);
        assert.equal(relay.livenessProbe.httpGet.path, '/health');
        assert.equal(relay.livenessProbe.httpGet.port, 'http');
        assert.deepEqual(relay.ports, [{name: 'http', containerPort: 8080, protocol: 'TCP'}]);
        assert.ok(!relay.ports.some((p) => p.containerPort === 8081), '8081 must stay loopback-only');
    });

    await t.test('hardened pod and containers', async () => {
        const {pod} = await deploymentOf();
        assert.equal(pod.automountServiceAccountToken, false);
        assert.equal(pod.securityContext.runAsNonRoot, true);
        assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
        for (const c of [...pod.initContainers, ...pod.containers]) {
            assert.equal(c.securityContext.readOnlyRootFilesystem, true, c.name);
            assert.equal(c.securityContext.allowPrivilegeEscalation, false, c.name);
            assert.deepEqual(c.securityContext.capabilities.drop, ['ALL'], c.name);
        }
    });

    await t.test('secrets: existing Secret reference only, materialized into memory, relay mounts it read-only', async () => {
        const {output, pod} = await deploymentOf(['--set', 'existingSecret.createTokenKey=ct', '--set', 'existingSecret.membersKey=team.jsonl']);
        const volumes = Object.fromEntries(pod.volumes.map((volume) => [volume.name, volume]));
        assert.equal(volumes['secret-source'].secret.secretName, 'relay-credentials');
        assert.equal(volumes['secret-source'].secret.defaultMode, 0o440);
        assert.deepEqual(volumes['secret-source'].secret.items.map((item) => item.key).sort(), ['ct', 'team.jsonl']);
        assert.equal(volumes.secrets.emptyDir.medium, 'Memory');
        const relay = container(pod, 'relay');
        const mounts = Object.fromEntries(relay.volumeMounts.map((mount) => [mount.name, mount]));
        assert.equal(mounts.secrets.mountPath, '/run/pairlobby-secrets');
        assert.equal(mounts.secrets.readOnly, true);
        assert.ok(!('secret-source' in mounts), 'relay mounts the projected Secret directly');
        assert.ok(relay.volumeMounts.every((mount) => !mount.subPath), 'subPath mounts never see Secret updates');
        const [init] = pod.initContainers;
        assert.deepEqual(init.command, ['node', '/app/dist/packaging/container/src/k8s-secrets-main.js', 'once']);
        const initEnv = Object.fromEntries(init.env.map(({name, value}) => [name, value]));
        assert.equal(initEnv.PAIRLOBBY_K8S_CREATE_TOKEN_KEY, 'ct');
        assert.equal(initEnv.PAIRLOBBY_K8S_MEMBERS_KEY, 'team.jsonl');
        assert.equal(initEnv.PAIRLOBBY_DEPLOY_MEMBERS_NAME, 'members.jsonl');
        assert.doesNotMatch(output.text, /stringData|plm_|tokenSha256/);
    });

    await t.test('refresh sidecar is optional', async () => {
        const on = await deploymentOf();
        assert.deepEqual(container(on.pod, 'refresh-secrets').command.at(-1), 'watch');
        const off = await deploymentOf(['--set', 'secrets.refreshSidecar=false']);
        assert.equal(container(off.pod, 'refresh-secrets'), undefined);
        assert.equal(off.pod.containers.length, 1);
    });

    await t.test('PVCs: ReadWriteOncePod, kept on uninstall, cluster default class unless set', async () => {
        const {byKind} = await rendered();
        const claims = byKind('PersistentVolumeClaim');
        assert.deepEqual(claims.map((claim) => claim.metadata.name).sort(), ['test-pairlobby-backups', 'test-pairlobby-data']);
        for (const claim of claims) {
            assert.deepEqual(claim.spec.accessModes, ['ReadWriteOncePod']);
            assert.equal(claim.spec.volumeMode, 'Filesystem');
            assert.equal(claim.metadata.annotations['helm.sh/resource-policy'], 'keep');
            assert.ok(!('storageClassName' in claim.spec));
        }
        const withClass = (await rendered(['--set', 'persistence.data.storageClassName=fast-block'])).byKind('PersistentVolumeClaim');
        assert.equal(withClass.find((claim) => claim.metadata.name.endsWith('-data')).spec.storageClassName, 'fast-block');
    });

    await t.test('existing claims are used and not created', async () => {
        const {output, pod} = await deploymentOf(['--set', 'persistence.data.existingClaim=rooms', '--set', 'persistence.backups.existingClaim=rooms-backups']);
        assert.equal(output.byKind('PersistentVolumeClaim').length, 0);
        const volumes = Object.fromEntries(pod.volumes.map((volume) => [volume.name, volume]));
        assert.equal(volumes.data.persistentVolumeClaim.claimName, 'rooms');
        assert.equal(volumes.backups.persistentVolumeClaim.claimName, 'rooms-backups');
        assert.notEqual((await template(['--set', 'persistence.data.existingClaim=same', '--set', 'persistence.backups.existingClaim=same'])).code, 0);
    });

    await t.test('image by digest', async () => {
        const digest = `sha256:${'a'.repeat(64)}`;
        const {pod} = await deploymentOf(['--set', 'image.repository=registry.example.test/pairlobby-relay', '--set', `image.digest=${digest}`]);
        for (const c of [...pod.initContainers, ...pod.containers]) {
            assert.equal(c.image, `registry.example.test/pairlobby-relay@${digest}`);
        }
    });

    await t.test('chart carries no provider-specific identifiers or classes', async () => {
        const files = ['Chart.yaml', 'values.yaml', 'values.schema.json', 'README.md', ...(await readdir(join(CHART, 'templates'))).map((name) => join('templates', name))];
        const text = (await Promise.all(files.map((name) => readFile(join(CHART, name), 'utf8')))).join('\n');
        for (const pattern of [/\b\d{12}\b/, /amazonaws\.com/, /\bgp[23]\b/, /pd-(ssd|balanced|standard)/, /managed-(premium|csi)/, /\.azurecr\.io/, /gcr\.io|pkg\.dev/, /ebs\.csi|pd\.csi|disk\.csi/]) {
            assert.doesNotMatch(text.replace(/sha256:[0-9a-f]{64}/g, ''), pattern);
        }
    });
});

// ---------------------------------------------------------------------------------------
// Secret materializer helper (compiled from packaging/container/src/k8s-secrets.ts).

const {MaterializeError, materializeSecrets, watchSecrets} = await import(join(DIST, 'packaging/container/src/k8s-secrets.js'));

/** A directory laid out like a projected Secret volume: key -> ..data/key symlinks, 0440. */
async function projectedSecret(root, entries) {
    const source = join(root, 'source');
    const generation = join(source, `..${Date.now()}_${Math.random().toString(36).slice(2)}`);
    await mkdir(generation, {recursive: true});
    for (const [key, value] of Object.entries(entries)) {
        await writeFile(join(generation, key), value);
        await chmod(join(generation, key), 0o440);
    }
    const data = join(source, '..data');
    await rm(data, {force: true});
    await symlink(generation, data);
    for (const key of Object.keys(entries)) {
        await rm(join(source, key), {force: true});
        await symlink(join('..data', key), join(source, key));
    }
    return source;
}

async function setup(t, members) {
    const root = await scratch(t, 'relay-deploy-k8s-');
    const target = join(root, 'target');
    await mkdir(target, {mode: 0o700});
    const issued = [];
    for (const handle of members) {
        issued.push(await issueMemberToken(handle));
    }
    const createToken = `ct_${canary('k8s')}`;
    const source = await projectedSecret(root, {'create-token': `${createToken}\n`, 'members.jsonl': issued.map((m) => JSON.stringify(m.line)).join('\n')});
    const options = {sourceDirectory: source, targetDirectory: target, keys: {createToken: 'create-token', members: 'members.jsonl'}, targetNames: {createToken: 'create-token', members: 'members.jsonl'}};
    return {root, source, target, options, issued, createToken};
}

test('materializer writes owner-only regular files from a projected Secret', async (t) => {
    const {target, options, createToken, issued} = await setup(t, ['solo']);
    const outcome = await materializeSecrets(options);
    assert.deepEqual(outcome, {createToken: 'written', members: 'written', memberCount: 1});
    for (const name of ['create-token', 'members.jsonl']) {
        const info = await lstat(join(target, name));
        assert.ok(info.isFile() && !info.isSymbolicLink(), `${name} is not a regular file`);
        assert.equal(info.mode & 0o777, 0o600, `${name} mode`);
    }
    assert.equal(await readFile(join(target, 'create-token'), 'utf8'), `${createToken}\n`);
    assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), JSON.stringify(issued[0].line), 'single member without final newline (regression)');
    assert.deepEqual(await materializeSecrets(options), {createToken: 'unchanged', members: 'unchanged', memberCount: 1});
});

test('materializer replaces atomically when the Secret changes', async (t) => {
    const {root, target, options, issued} = await setup(t, ['alpha']);
    await materializeSecrets(options);
    const before = (await stat(join(target, 'members.jsonl'))).ino;
    const added = await issueMemberToken('bravo');
    await projectedSecret(root, {'create-token': 'ct_same\n', 'members.jsonl': `${JSON.stringify(issued[0].line)}\n${JSON.stringify(added.line)}\n`});
    const outcome = await materializeSecrets(options);
    assert.equal(outcome.members, 'written');
    assert.equal(outcome.memberCount, 2);
    assert.notEqual((await stat(join(target, 'members.jsonl'))).ino, before, 'not replaced by rename');
    assert.deepEqual((await readdir(target)).sort(), ['create-token', 'members.jsonl'], 'temporary files left behind');
});

const malformedMembers = (marker) => [`{"handle":"xyz","tokenSha256":"${marker}"`, `${marker}\n`, `[${JSON.stringify(marker)}]\n`];

test('malformed members are refused in both modes, keep the last valid files and are redacted', async (t) => {
    const {root, target, options} = await setup(t, ['alpha']);
    await materializeSecrets(options);
    const goodMembers = await readFile(join(target, 'members.jsonl'), 'utf8');
    const goodToken = await readFile(join(target, 'create-token'), 'utf8');
    const marker = canary('k8s-members');
    for (const requireMembers of [true, false]) {
        for (const members of malformedMembers(marker)) {
            await projectedSecret(root, {'create-token': `ct_new_${marker}\n`, 'members.jsonl': members});
            await assert.rejects(materializeSecrets({...options, requireMembers}), (error) => {
                assert.ok(error instanceof MaterializeError);
                assert.equal(error.code, 'members_invalid');
                assertNoCanary(assert, errorText(error), marker, 'materializer error');
                return true;
            });
            assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), goodMembers);
            assert.equal(await readFile(join(target, 'create-token'), 'utf8'), goodToken, 'create token replaced although members were invalid');
        }
    }
});

test('a missing members key is invalid in both modes and keeps the last valid files', async (t) => {
    const {root, target, options} = await setup(t, ['alpha']);
    await materializeSecrets(options);
    const goodMembers = await readFile(join(target, 'members.jsonl'), 'utf8');
    // A new Secret generation without the members key leaves a dangling key symlink, as kubelet would.
    await projectedSecret(root, {'create-token': 'ct_other\n'});
    for (const requireMembers of [true, false]) {
        await assert.rejects(materializeSecrets({...options, requireMembers}), (error) => error.code === 'secret_unreadable');
        assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), goodMembers);
    }
});

test('startup refuses a valid empty member list', async (t) => {
    const {root, target, options} = await setup(t, ['alpha']);
    for (const empty of ['', '\n\n']) {
        await projectedSecret(root, {'create-token': 'ct_start\n', 'members.jsonl': empty});
        await assert.rejects(materializeSecrets(options), (error) => error.code === 'members_empty');
        await assert.rejects(materializeSecrets({...options, requireMembers: true}), (error) => error.code === 'members_empty');
    }
    assert.deepEqual(await readdir(target), [], 'startup wrote files for an empty list');
});

test('refresh materializes a valid empty member list, revoking everyone', async (t) => {
    const {root, target, options} = await setup(t, ['alpha']);
    await materializeSecrets(options);
    const tokenText = await readFile(join(options.sourceDirectory, 'create-token'), 'utf8');
    await projectedSecret(root, {'create-token': tokenText, 'members.jsonl': ''});
    const outcome = await materializeSecrets({...options, requireMembers: false});
    assert.deepEqual(outcome, {createToken: 'unchanged', members: 'written', memberCount: 0});
    assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), '');
    assert.equal((await lstat(join(target, 'members.jsonl'))).mode & 0o777, 0o600);
});

test('invalid create token and missing keys are refused', async (t) => {
    const {root, options, issued, createToken} = await setup(t, ['alpha']);
    for (const token of ['', '\n', 'two words\n', 'a\u0000b']) {
        await projectedSecret(root, {'create-token': token, 'members.jsonl': JSON.stringify(issued[0].line)});
        await assert.rejects(materializeSecrets(options), (error) => error.code === 'create_token_invalid');
    }
    await projectedSecret(root, {'create-token': `${createToken}\n`, 'members.jsonl': JSON.stringify(issued[0].line)});
    await assert.rejects(materializeSecrets({...options, keys: {...options.keys, members: 'absent.jsonl'}}), (error) => error.code === 'secret_unreadable');
});

test('key and target names must be plain file names', async (t) => {
    const {options} = await setup(t, ['alpha']);
    for (const bad of ['../members.jsonl', '..data', 'a/b', '', '.', '..']) {
        await assert.rejects(materializeSecrets({...options, keys: {...options.keys, members: bad}}), (error) => error.code === 'key_invalid', bad);
        await assert.rejects(materializeSecrets({...options, targetNames: {...options.targetNames, members: bad}}), (error) => error.code === 'key_invalid', bad);
    }
    await assert.rejects(materializeSecrets({...options, targetNames: {createToken: 'same', members: 'same'}}), (error) => error.code === 'key_invalid');
});

test('watch refreshes members, keeps the last valid copy on bad updates, revokes on a valid empty list and logs fixed codes only', async (t) => {
    const {root, target, options, issued} = await setup(t, ['alpha']);
    const logs = [];
    const controller = new AbortController();
    const watching = watchSecrets({...options, intervalMs: 50, log: (line) => logs.push(line), signal: controller.signal});
    // Registered after scratch(), so LIFO cleanup stops the watcher before its directories go.
    cleanup(t, async () => {
        controller.abort();
        await watching;
    });
    const waitUntil = async (check) => {
        for (let i = 0; i < 100; i += 1) {
            if (await check()) {
                return;
            }
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('timed out');
    };
    await waitUntil(async () => (await readFile(join(target, 'members.jsonl'), 'utf8').catch(() => '')) !== '');
    const added = await issueMemberToken('bravo');
    const tokenText = await readFile(join(options.sourceDirectory, 'create-token'), 'utf8');
    await projectedSecret(root, {'create-token': tokenText, 'members.jsonl': `${JSON.stringify(issued[0].line)}\n${JSON.stringify(added.line)}`});
    await waitUntil(async () => (await readFile(join(target, 'members.jsonl'), 'utf8')).includes('"bravo"'));
    const good = await readFile(join(target, 'members.jsonl'), 'utf8');
    const marker = canary('k8s-watch');
    await projectedSecret(root, {'create-token': tokenText, 'members.jsonl': `not json ${marker}`});
    await waitUntil(() => logs.some((line) => line.code === 'members_invalid'));
    assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), good, 'malformed refresh replaced last-known-good');
    await projectedSecret(root, {'create-token': tokenText});
    await waitUntil(() => logs.some((line) => line.code === 'secret_unreadable'));
    assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), good, 'missing key replaced last-known-good');
    await projectedSecret(root, {'create-token': 'ct_rotated\n', 'members.jsonl': good});
    await waitUntil(() => logs.some((line) => line.event === 'create-token-changed-restart-required'));
    // A valid empty list is a deliberate revocation of everyone, not a failure.
    await projectedSecret(root, {'create-token': 'ct_rotated\n', 'members.jsonl': ''});
    await waitUntil(() => logs.some((line) => line.event === 'members-empty-all-revoked'));
    assert.equal(await readFile(join(target, 'members.jsonl'), 'utf8'), '');
    controller.abort();
    await watching;
    const text = JSON.stringify(logs);
    assertNoCanary(assert, text, marker, 'watch log');
    assertNoCanary(assert, text, 'ct_rotated', 'watch log');
    assertNoCanary(assert, text, added.token, 'watch log');
    assert.equal(logs.filter((line) => line.code === 'members_invalid').length, 1, 'repeated failures are logged once');
});

test('materializer tightens permissions even when secret bytes are unchanged', async (t) => {
    const {options,target} = await setup(t, ['alpha']);
    await materializeSecrets(options);
    await chmod(join(target,'members.jsonl'),0o644);
    assert.equal((await materializeSecrets(options)).members,'written');
    assert.equal((await stat(join(target,'members.jsonl'))).mode & 0o077,0);
});
