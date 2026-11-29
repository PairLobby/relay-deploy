// Backup and restore: consistent snapshots of a real runtime database, verified manifests,
// no destructive restore, tamper detection and safe retention.
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {PairLobbyClient} from '@pairlobby/client';
import {link, mkdir, open, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import test from 'node:test';
import {checkRelay, startServer} from '@pairlobby/local-server';
import {cleanup, backupModule, errorText, freePort, scratch} from './helpers.mjs';

const {createBackup, restoreBackup} = await backupModule();

async function runtimeDatabase(t, {keepRunning = false} = {}) {
    const root = await scratch(t);
    const dataDirectory = join(root, 'data');
    const backupDirectory = join(root, 'backups');
    await mkdir(dataDirectory, {mode: 0o700});
    await mkdir(backupDirectory, {mode: 0o700});
    const createToken = `test-${randomBytes(16).toString('hex')}`;
    const port = await freePort();
    const relay = await startServer({host: '127.0.0.1', port, publicUrl: `http://127.0.0.1:${port}`, dataFile: join(dataDirectory, 'rooms.sqlite'), createToken});
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await relay.close(); } };
    cleanup(t, close);
    const steps = await checkRelay(relay.url, {createToken});
    assert.ok(steps.every((step) => step.ok), `runtime self-check failed: ${steps.filter((s) => !s.ok).map((s) => s.name).join(', ')}`);
    if (!keepRunning) {
        await close();
    }
    return {root, dataDirectory, backupDirectory, relay, createToken};
}

async function readManifest(path) {
    return JSON.parse(await readFile(path, 'utf8'));
}

test('backup publishes a sibling database and manifest', async (t) => {
    const {dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    assert.equal(dirname(result.manifest), backupDirectory);
    assert.equal(dirname(result.database), backupDirectory);
    const manifest = await readManifest(result.manifest);
    const serialized = JSON.stringify(manifest);
    assert.ok(serialized.includes(basename(result.database)), 'manifest does not name its database');
    assert.ok(!serialized.includes(dataDirectory) && !serialized.includes(backupDirectory), 'manifest names a path rather than a sibling file');
    assert.ok(!serialized.includes(`/${basename(result.database)}`), 'manifest names the database by path');
    assert.ok(serialized.includes('0.37.0'), 'manifest does not record the runtime version');
    assert.match(serialized, /[0-9a-f]{64}/, 'manifest has no SHA-256 checksum');
});

test('backup of a live relay preserves a room, message and attachment through restore', async (t) => {
    const {root, dataDirectory, backupDirectory, relay: original, createToken: originalToken} = await runtimeDatabase(t, {keepRunning: true});
    const client = new PairLobbyClient(original.url, originalToken);
    const room = await client.createRoom('Restore evidence', {displayName: 'operator', kind: 'human'});
    const bytes = new Uint8Array(1200 * 1024).fill(71);
    const file = await client.uploadFile(room.roomId, room.participantCredential, 'evidence.bin', bytes, 'application/octet-stream');
    await client.send(room.roomId, room.participantCredential, {type: 'message', payload: {text: 'Keep this message across restore', priority: 'normal', attachments: [file]}, idempotencyKey: `ev_${'B'.repeat(26)}`});
    const result = await createBackup({dataDirectory, backupDirectory});
    const restored = join(root, 'restored');
    const outcome = await restoreBackup({manifestPath: result.manifest, dataDirectory: restored});
    assert.equal(outcome.runtimeVersion, '0.37.0');
    const port = await freePort();
    const relay = await startServer({host: '127.0.0.1', port, publicUrl: `http://127.0.0.1:${port}`, dataFile: outcome.database, createToken: originalToken});
    cleanup(t, () => relay.close());
    const response = await fetch(`${relay.url}/v1/rooms/${room.roomId}/events?after=0&limit=100`, {headers: {authorization: `Bearer ${room.participantCredential}`}});
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.ok(page.events.some((event) => event.payload?.text === 'Keep this message across restore'));
    const download = await fetch(`${relay.url}/v1/rooms/${room.roomId}/files/${file.fileId}`, {headers: {authorization: `Bearer ${room.participantCredential}`}});
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
});

test('restore into an absent destination works', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    const outcome = await restoreBackup({manifestPath: result.manifest, dataDirectory: join(root, 'absent')});
    assert.ok((await stat(outcome.database)).size > 0);
});

test('restore refuses a non-empty destination and leaves it untouched', async (t) => {
    const {dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    const before = await readFile(join(dataDirectory, 'rooms.sqlite'));
    await assert.rejects(restoreBackup({manifestPath: result.manifest, dataDirectory}));
    assert.deepEqual(await readFile(join(dataDirectory, 'rooms.sqlite')), before);
});

test('restore refuses a tampered database and makes nothing visible', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    const handle = await open(result.database, 'r+');
    const {size} = await handle.stat();
    const offset = Math.floor(size / 2);
    const byte = Buffer.alloc(1);
    await handle.read(byte, 0, 1, offset);
    byte[0] ^= 0xff;
    await handle.write(byte, 0, 1, offset);
    await handle.close();
    const destination = join(root, 'restore-target');
    await mkdir(destination, {mode: 0o700});
    await assert.rejects(restoreBackup({manifestPath: result.manifest, dataDirectory: destination}));
    assert.deepEqual((await readdir(destination)).filter((name) => !name.startsWith('.')), []);
});

test('restore refuses a manifest naming a path outside its directory', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    const manifest = await readManifest(result.manifest);
    const name = basename(result.database);
    const forged = JSON.parse(JSON.stringify(manifest).replaceAll(JSON.stringify(name), JSON.stringify(`../data/rooms.sqlite`)));
    const forgedPath = join(backupDirectory, 'forged.manifest.json');
    await writeFile(forgedPath, JSON.stringify(forged), {mode: 0o600});
    await assert.rejects(restoreBackup({manifestPath: forgedPath, dataDirectory: join(root, 'x')}));
    const absolute = JSON.parse(JSON.stringify(manifest).replaceAll(JSON.stringify(name), JSON.stringify(join(dataDirectory, 'rooms.sqlite'))));
    await writeFile(forgedPath, JSON.stringify(absolute), {mode: 0o600});
    await assert.rejects(restoreBackup({manifestPath: forgedPath, dataDirectory: join(root, 'y')}));
});

test('restore refuses an unsupported runtime version', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const result = await createBackup({dataDirectory, backupDirectory});
    const text = await readFile(result.manifest, 'utf8');
    assert.ok(text.includes('0.37.0'));
    const forgedPath = join(backupDirectory, 'old.manifest.json');
    await writeFile(forgedPath, text.replaceAll('0.37.0', '0.36.2'), {mode: 0o600});
    await assert.rejects(restoreBackup({manifestPath: forgedPath, dataDirectory: join(root, 'z')}));
});

test('restore refuses a database that is not a runtime database', async (t) => {
    const {root, backupDirectory} = await runtimeDatabase(t);
    const {DatabaseSync} = await import('node:sqlite');
    const foreignData = join(root, 'foreign');
    await mkdir(foreignData, {mode: 0o700});
    const db = new DatabaseSync(join(foreignData, 'rooms.sqlite'));
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO unrelated (value) VALUES (\'x\');');
    db.close();
    // Either the backup refuses it, or the restore must.
    let manifest;
    try {
        manifest = (await createBackup({dataDirectory: foreignData, backupDirectory})).manifest;
    } catch {
        return;
    }
    await assert.rejects(restoreBackup({manifestPath: manifest, dataDirectory: join(root, 'w')}));
});

test('backup of a missing database fails and keeps earlier backups', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    const first = await createBackup({dataDirectory, backupDirectory});
    await assert.rejects(createBackup({dataDirectory: join(root, 'nothing-here'), backupDirectory}), (error) => {
        assert.ok(errorText(error).length > 0);
        return true;
    });
    assert.ok((await stat(first.manifest)).isFile());
    assert.ok((await stat(first.database)).isFile());
});

test('retention keeps the newest valid backups and preserves unrelated files', async (t) => {
    const {dataDirectory, backupDirectory} = await runtimeDatabase(t);
    await writeFile(join(backupDirectory, 'operator-notes.txt'), 'keep');
    await writeFile(join(backupDirectory, 'partial.sqlite.tmp'), 'incomplete');
    const results = [];
    for (let index = 0; index < 4; index += 1) {
        results.push(await createBackup({dataDirectory, backupDirectory, keep: 2}));
        await new Promise((r) => setTimeout(r, 1100));
    }
    const names = await readdir(backupDirectory);
    assert.ok(names.includes('operator-notes.txt'));
    assert.ok(names.includes('partial.sqlite.tmp'));
    for (const kept of results.slice(-2)) {
        assert.ok(names.includes(basename(kept.manifest)));
        assert.ok(names.includes(basename(kept.database)));
    }
    for (const removed of results.slice(0, 2)) {
        assert.ok(!names.includes(basename(removed.manifest)));
        assert.ok(!names.includes(basename(removed.database)));
    }
});

test('a stale backup lock from a killed writer cannot block future snapshots', async (t) => {
    const {dataDirectory, backupDirectory} = await runtimeDatabase(t);
    await writeFile(join(backupDirectory, '.backup.lock'), 'stale fixture', {mode: 0o600});
    const result = await createBackup({dataDirectory, backupDirectory});
    assert.ok((await stat(result.manifest)).isFile());
});

test('concurrent snapshots and retention preserve a valid restoreable backup', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    await Promise.all(Array.from({length: 3}, () => createBackup({dataDirectory, backupDirectory, keep: 1})));
    const manifests = (await readdir(backupDirectory)).filter((name) => name.endsWith('.manifest.json'));
    assert.ok(manifests.length >= 1);
    let restored = false;
    for (const name of manifests) {
        try {
            await restoreBackup({manifestPath: join(backupDirectory, name), dataDirectory: join(root, 'concurrent-restored')});
            restored = true;
            break;
        } catch {}
    }
    assert.ok(restored, 'retention left no usable backup');
});

test('an interrupted published restore does not strand subsequent backups', async (t) => {
    const {root, dataDirectory, backupDirectory} = await runtimeDatabase(t);
    await link(join(dataDirectory, 'rooms.sqlite'), join(dataDirectory, `.restore-${randomUUID()}.pending`));
    await writeFile(join(dataDirectory, '.restore.lock'), 'stale fixture', {mode: 0o600});
    const result = await createBackup({dataDirectory, backupDirectory});
    await restoreBackup({manifestPath: result.manifest, dataDirectory: join(root, 'recovered')});
});
