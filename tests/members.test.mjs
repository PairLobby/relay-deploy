// Membership store: runtime-compatible JSONL, SHA-256 revisions, compare-and-swap under an
// exclusive lock, single-member parsing, credential handling and redaction.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile, stat, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {issueMemberToken, parseMembers} from '@pairlobby/local-server';
import {DIST, assertNoCanary, canary, errorText, membersModule, scratch} from './helpers.mjs';

const {initializeMembers, issueMember, listMembers, revokeMember} = await membersModule();

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const handles = (listing) => listing.members.map((member) => member.handle).sort();

async function freshStore(t) {
    const directory = await scratch(t);
    const storePath = join(directory, 'secrets', 'members.jsonl');
    const listing = await initializeMembers(storePath);
    return {directory, storePath, listing};
}

test('initialize creates an owner-only empty store and refuses overwrite', async (t) => {
    const {storePath, listing} = await freshStore(t);
    assert.deepEqual(listing.members, []);
    assert.equal(listing.revision, sha256(await readFile(storePath, 'utf8')));
    if (process.platform !== 'win32') {
        assert.equal((await stat(storePath)).mode & 0o077, 0);
    }
    await assert.rejects(initializeMembers(storePath));
});

test('revision is the SHA-256 of the complete file', async (t) => {
    const {storePath} = await freshStore(t);
    const {line} = await issueMemberToken('ada');
    await writeFile(storePath, `${JSON.stringify(line)}\n`, {mode: 0o600});
    const listing = await listMembers(storePath);
    assert.equal(listing.revision, sha256(await readFile(storePath, 'utf8')));
});

test('a single member without a final newline is listed (regression)', async (t) => {
    const {storePath} = await freshStore(t);
    const {line} = await issueMemberToken('solo', 'Solo Person');
    await writeFile(storePath, JSON.stringify(line), {mode: 0o600});
    const listing = await listMembers(storePath);
    assert.deepEqual(listing.members, [{handle: 'solo', name: 'Solo Person'}]);
});

test('a single member with a final newline is listed (regression)', async (t) => {
    const {storePath} = await freshStore(t);
    const {line} = await issueMemberToken('solo');
    await writeFile(storePath, `${JSON.stringify(line)}\n`, {mode: 0o600});
    assert.deepEqual(handles(await listMembers(storePath)), ['solo']);
});

test('many members are listed', async (t) => {
    const {storePath} = await freshStore(t);
    const lines = [];
    for (const handle of ['amy', 'bob', 'cyd']) {
        lines.push(JSON.stringify((await issueMemberToken(handle)).line));
    }
    await writeFile(storePath, `${lines.join('\n')}\n`, {mode: 0o600});
    assert.deepEqual(handles(await listMembers(storePath)), ['amy', 'bob', 'cyd']);
});

test('issue writes the token once to a new owner-only file; listing never shows credentials', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const tokenPath = join(directory, 'ada.token');
    const result = await issueMember({storePath, tokenPath, handle: 'ada', name: 'Ada', expectedRevision: listing.revision});
    assert.deepEqual(result.member, {handle: 'ada', name: 'Ada'});
    const token = (await readFile(tokenPath, 'utf8')).trim();
    assert.match(token, /^plm_/);
    if (process.platform !== 'win32') {
        assert.equal((await stat(tokenPath)).mode & 0o077, 0);
    }
    const stored = await readFile(storePath, 'utf8');
    assert.ok(!stored.includes(token), 'members file contains the raw token');
    assert.equal(parseMembers(stored).size, 1, 'store is not valid runtime input');
    assert.doesNotMatch(stored.split('\n')[0] ?? '', /^\s*\{\s*"(version|schema)/, 'a wrapper header was inserted');
    const after = await listMembers(storePath);
    assert.equal(after.revision, result.revision);
    const visible = JSON.stringify(after) + JSON.stringify(result);
    assert.ok(!visible.includes(token));
    assert.doesNotMatch(visible, /tokenSha256/);
    const verifier = JSON.parse(stored.trim().split('\n')[0]).tokenSha256;
    assert.ok(verifier && !visible.includes(verifier), 'listing exposes the stored credential verifier');
    for (const member of after.members) {
        assert.deepEqual(Object.keys(member).sort().filter((key) => !['handle', 'name'].includes(key)), []);
    }
});

test('issue refuses an existing token file and leaves the store unchanged', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const tokenPath = join(directory, 'existing.token');
    await writeFile(tokenPath, 'keep me', {mode: 0o600});
    await assert.rejects(issueMember({storePath, tokenPath, handle: 'ada', expectedRevision: listing.revision}));
    assert.equal(await readFile(tokenPath, 'utf8'), 'keep me');
    assert.equal((await listMembers(storePath)).revision, listing.revision);
});

test('duplicate handle is refused', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const first = await issueMember({storePath, tokenPath: join(directory, 'a1'), handle: 'ada', expectedRevision: listing.revision});
    await assert.rejects(issueMember({storePath, tokenPath: join(directory, 'a2'), handle: 'ada', expectedRevision: first.revision}));
    assert.deepEqual(handles(await listMembers(storePath)), ['ada']);
});

test('stale revision fails with revision_conflict for issue and revoke', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const first = await issueMember({storePath, tokenPath: join(directory, 'a'), handle: 'ada', expectedRevision: listing.revision});
    await assert.rejects(
        issueMember({storePath, tokenPath: join(directory, 'b'), handle: 'bob', expectedRevision: listing.revision}),
        (error) => error.code === 'revision_conflict',
    );
    await assert.rejects(stat(join(directory, 'b')), 'a token file was written for a failed issue');
    await assert.rejects(revokeMember({storePath, handle: 'ada', expectedRevision: listing.revision}), (error) => error.code === 'revision_conflict');
    assert.deepEqual(handles(await listMembers(storePath)), ['ada']);
    assert.equal((await listMembers(storePath)).revision, first.revision);
});

test('a revoked member is never restored by a writer holding an older revision', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const withAda = await issueMember({storePath, tokenPath: join(directory, 'a'), handle: 'ada', expectedRevision: listing.revision});
    const withBo = await issueMember({storePath, tokenPath: join(directory, 'b'), handle: 'bob', expectedRevision: withAda.revision});
    const revoked = await revokeMember({storePath, handle: 'ada', expectedRevision: withBo.revision});
    assert.deepEqual(handles(revoked), ['bob']);
    // A writer that read the list before the revocation tries to add someone.
    await assert.rejects(
        issueMember({storePath, tokenPath: join(directory, 'c'), handle: 'cyd', expectedRevision: withBo.revision}),
        (error) => error.code === 'revision_conflict',
    );
    assert.deepEqual(handles(await listMembers(storePath)), ['bob']);
});

test('revoking an unknown handle fails and leaves the store unchanged', async (t) => {
    const {storePath, listing} = await freshStore(t);
    await assert.rejects(revokeMember({storePath, handle: 'nobody', expectedRevision: listing.revision}));
    assert.equal((await listMembers(storePath)).revision, listing.revision);
});

test('concurrent writers from separate processes: exactly one wins per revision', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const writers = 8;
    const script = `
        const {issueMember} = await import(${JSON.stringify(join(DIST, 'packages/admin/src/members.js'))});
        const [storePath, tokenPath, handle, expectedRevision] = process.argv.slice(1);
        try {
            await issueMember({storePath, tokenPath, handle, expectedRevision});
            process.stdout.write('ok');
        } catch (error) {
            process.stdout.write(String(error.code ?? 'error'));
        }
    `;
    const outcomes = await Promise.all(
        Array.from({length: writers}, (_, index) => new Promise((resolve) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script, storePath, join(directory, `w${index}.token`), `writer${index}`, listing.revision], {stdio: ['ignore', 'pipe', 'inherit']});
            let out = '';
            child.stdout.on('data', (chunk) => (out += chunk));
            child.on('close', () => resolve(out));
        })),
    );
    const wins = outcomes.filter((outcome) => outcome === 'ok');
    assert.equal(wins.length, 1, `outcomes: ${outcomes.join(',')}`);
    for (const outcome of outcomes.filter((o) => o !== 'ok')) {
        assert.ok(['revision_conflict', 'store_busy'].includes(outcome), `unexpected outcome ${outcome}`);
    }
    const final = await listMembers(storePath);
    assert.equal(final.members.length, 1);
    assert.equal(parseMembers(await readFile(storePath, 'utf8')).size, 1);
});

test('a writer killed mid-update never leaves a torn store, and a leftover lock is reported, not stolen', async (t) => {
    // The contract forbids automatic stale-lock stealing, so a lock left by a killed writer
    // must surface as store_busy; either way the store is the old or the new complete file.
    const {directory, storePath, listing} = await freshStore(t);
    const original = await readFile(storePath, 'utf8');
    const script = `
        const {issueMember} = await import(${JSON.stringify(join(DIST, 'packages/admin/src/members.js'))});
        const [storePath, tokenPath, expectedRevision] = process.argv.slice(1);
        const pending = issueMember({storePath, tokenPath, handle: 'crash', expectedRevision});
        setImmediate(() => process.kill(process.pid, 'SIGKILL'));
        await pending;
    `;
    await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, storePath, join(directory, 'crash.token'), listing.revision], {stdio: 'ignore'});
        child.on('close', resolve);
    });
    const text = await readFile(storePath, 'utf8');
    const size = parseMembers(text).size;
    assert.ok(text === original || size === 1, 'store is neither the old nor the new complete file');
    const current = await listMembers(storePath);
    try {
        await issueMember({storePath, tokenPath: join(directory, 'next.token'), handle: 'next', expectedRevision: current.revision});
        assert.ok(handles(await listMembers(storePath)).includes('next'));
    } catch (error) {
        assert.equal(error.code, 'store_busy', `unexpected failure ${error.code}`);
        assert.equal(await readFile(storePath, 'utf8'), text, 'a busy store was modified');
    }
});

test('invalid store content is redacted in errors', async (t) => {
    const {directory, storePath} = await freshStore(t);
    const marker = canary('members');
    const cases = [
        `{"handle":"ada","tokenSha256":"${marker}"`,
        `${marker}\n`,
        `{"handle":"ok","tokenSha256":"${'a'.repeat(64)}"}\n[${JSON.stringify(marker)}]\n`,
        `{"handle":"ada","tokenSha256":"${'b'.repeat(64)}","extra":"${marker}"}\n{"handle":"ada","tokenSha256":"${'b'.repeat(64)}"}\n`,
    ];
    for (const content of cases) {
        await writeFile(storePath, content, {mode: 0o600});
        await assert.rejects(listMembers(storePath), (error) => {
            assertNoCanary(assert, errorText(error), marker, 'listMembers error');
            return true;
        });
        await assert.rejects(revokeMember({storePath, handle: 'ada', expectedRevision: sha256(content)}), (error) => {
            assertNoCanary(assert, errorText(error), marker, 'revokeMember error');
            return true;
        });
        await assert.rejects(issueMember({storePath, tokenPath: join(directory, `x-${Math.random()}`), handle: 'zed', expectedRevision: sha256(content)}), (error) => {
            assertNoCanary(assert, errorText(error), marker, 'issueMember error');
            return true;
        });
        assert.equal(await readFile(storePath, 'utf8'), content, 'invalid store was modified');
    }
});

test('invalid handles and names are refused without echo', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    const marker = canary('handle');
    for (const handle of ['', `bad handle ${marker}`, `${marker}\n`, '../x']) {
        await assert.rejects(issueMember({storePath, tokenPath: join(directory, `h-${Math.random()}`), handle, expectedRevision: listing.revision}), (error) => {
            assertNoCanary(assert, errorText(error), marker, 'issueMember handle error');
            return true;
        });
    }
    assert.equal((await listMembers(storePath)).revision, listing.revision);
});

test('token output cannot enter the mounted secrets directory through a symlink', async (t) => {
    const {directory, storePath, listing} = await freshStore(t);
    await symlink(join(directory, 'secrets'), join(directory, 'credentials-link'));
    await assert.rejects(issueMember({storePath, tokenPath: join(directory, 'credentials-link', 'leak.token'), handle: 'alice', expectedRevision: listing.revision}), (error) => error.code === 'invalid_token_destination');
    assert.equal((await listMembers(storePath)).revision, listing.revision);
});
