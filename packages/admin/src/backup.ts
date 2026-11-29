import {DatabaseSync, backup as sqliteBackup} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod, link, lstat, mkdir, open, readdir, rename, unlink} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {SCHEMA, SCHEMA_VERSION} from '@pairlobby/local-server';
import {PublicError, RUNTIME_VERSION} from '../../config/src/index.js';
import {hasCode, readRegularText, syncDirectory, withExclusiveLock, writeNewPrivate} from './files.js';

export type BackupOptions = {dataDirectory: string; backupDirectory: string; keep?: number};
export type BackupResult = {manifest: string; database: string};
export type RestoreOptions = {manifestPath: string; dataDirectory: string};
export type RestoreResult = {database: string; runtimeVersion: string};
type SchemaRow = {type: string; name: string; tbl_name: string; sql: string | null};
type ColumnRow = {name: string; type: string; notnull: number; pk: number};
type SchemaCheck = {schemaFingerprint: string; sqliteUserVersion: number};
type BackupManifest = SchemaCheck & {
    format: 'pairlobby-relay-backup';
    schemaVersion: 1;
    relaySchemaVersion: number;
    runtimeVersion: string;
    database: string;
    sha256: string;
    createdAt: string;
};
type CompletedBackup = {path: string; manifest: BackupManifest};
const OWN_DATABASE = /^backup-[0-9]+-[a-f0-9-]{36}\.sqlite$/u;
const OWN_MANIFEST = /^backup-[0-9]+-[a-f0-9-]{36}\.manifest\.json$/u;

async function regular(path: string): Promise<void> {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new PublicError('invalid_backup_file', 'Use regular, unlinked database and manifest files.');
    }
}

/** A crash after restore publication can leave our second hard link; it is not another database owner. */
async function sourceDatabase(path: string): Promise<void> {
    const source = await lstat(path);
    if (!source.isFile() || source.isSymbolicLink()) {
        throw new PublicError('invalid_backup_file', 'The relay database must be a regular file.');
    }
    if (source.nlink === 1) {
        return;
    }
    let aliases = 0;
    for (const name of await readdir(dirname(path))) {
        if (!/^\.restore-[a-f0-9-]{36}\.pending$/u.test(name)) {
            continue;
        }
        const entry = await lstat(join(dirname(path), name)).catch(() => null);
        if (entry?.isFile() && entry.dev === source.dev && entry.ino === source.ino) {
            aliases++;
        }
    }
    if (source.nlink !== aliases + 1) {
        throw new PublicError('invalid_backup_file', 'The relay database has an unrecognized hard-link alias.');
    }
}

async function checksum(path: string): Promise<string> {
    const hash = createHash('sha256');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        for await (const chunk of file.createReadStream({autoClose: false})) {
            hash.update(chunk);
        }
    } finally {
        await file.close();
    }
    return hash.digest('hex');
}

function inspectSchema(path: string): SchemaCheck {
    const database = new DatabaseSync(path, {readOnly: true});
    const expected = new DatabaseSync(':memory:');
    try {
        const integrity = database.prepare('PRAGMA integrity_check').all();
        if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
            throw new PublicError('backup_corrupt', 'The database did not pass SQLite integrity validation.');
        }
        expected.exec(SCHEMA);
        const tables = expected.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
        for (const table of tables) {
            // Names originate only in the pinned runtime's schema, never in the backup.
            const name = String(table.name);
            if (!/^[a-z_]+$/u.test(name)) {
                throw new PublicError('schema_unsupported', 'The pinned runtime schema requires an updated backup validator.');
            }
            const needed = expected.prepare(`PRAGMA table_info("${name}")`).all() as ColumnRow[];
            const found = database.prepare(`PRAGMA table_info("${name}")`).all() as ColumnRow[];
            if (needed.some((column) => !found.some((candidate) => candidate.name === column.name && candidate.type === column.type && candidate.notnull === column.notnull && candidate.pk === column.pk))) {
                throw new PublicError('schema_unsupported', 'The database does not match the supported relay schema.');
            }
        }
        const relayVersion = database.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
        if (Number(relayVersion) !== SCHEMA_VERSION) {
            throw new PublicError('schema_unsupported', 'The database schema version does not match the pinned relay runtime.');
        }
        const schema = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all() as SchemaRow[];
        const version = Number(database.prepare('PRAGMA user_version').get()?.user_version);
        return {schemaFingerprint: createHash('sha256').update(JSON.stringify(schema)).digest('hex'), sqliteUserVersion: version};
    } finally {
        expected.close();
        database.close();
    }
}

async function copyIntoPrivateFile(source: string, target: string): Promise<void> {
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const output = await open(target, constants.O_WRONLY | constants.O_NOFOLLOW);
        try {
            const buffer = Buffer.alloc(1024 * 1024);
            let position = 0;
            while (true) {
                const {bytesRead} = await input.read(buffer, 0, buffer.length, position);
                if (bytesRead === 0) {
                    break;
                }
                let written = 0;
                while (written < bytesRead) {
                    const {bytesWritten} = await output.write(buffer, written, bytesRead - written, position + written);
                    if (bytesWritten === 0) {
                        throw new Error('Incomplete write');
                    }
                    written += bytesWritten;
                }
                position += bytesRead;
            }
            await output.sync();
        } finally {
            await output.close();
        }
    } finally {
        await input.close();
    }
}

async function readManifest(path: string): Promise<BackupManifest> {
    try {
        const input: unknown = JSON.parse(await readRegularText(path, 64 * 1024));
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new Error();
        }
        const value = input as Record<string, unknown>;
        const keys = ['format', 'schemaVersion', 'relaySchemaVersion', 'runtimeVersion', 'database', 'sha256', 'createdAt', 'schemaFingerprint', 'sqliteUserVersion'];
        if (Object.keys(value).length !== keys.length || Object.keys(value).some((key) => !keys.includes(key)) || value.format !== 'pairlobby-relay-backup' || value.schemaVersion !== 1 || value.relaySchemaVersion !== SCHEMA_VERSION || value.runtimeVersion !== RUNTIME_VERSION || typeof value.database !== 'string' || !OWN_DATABASE.test(value.database) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256) || typeof value.schemaFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.schemaFingerprint) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.sqliteUserVersion !== 'number' || !Number.isSafeInteger(value.sqliteUserVersion) || value.sqliteUserVersion < 0) {
            throw new Error();
        }
        return {
            format: 'pairlobby-relay-backup', schemaVersion: 1, relaySchemaVersion: SCHEMA_VERSION,
            runtimeVersion: RUNTIME_VERSION, database: value.database, sha256: value.sha256,
            createdAt: value.createdAt, schemaFingerprint: value.schemaFingerprint, sqliteUserVersion: value.sqliteUserVersion
        };
    } catch {
        throw new PublicError('invalid_backup_manifest', 'The backup manifest is invalid or incompatible with this runtime.');
    }
}

async function prune(directory: string, keep: number, newest: string): Promise<void> {
    const completed: CompletedBackup[] = [];
    for (const name of await readdir(directory)) {
        if (!OWN_MANIFEST.test(name)) {
            continue;
        }
        const path = join(directory, name);
        try {
            const manifest = await readManifest(path);
            if (manifest.database !== name.replace('.manifest.json', '.sqlite')) {
                continue;
            }
            await regular(join(directory, manifest.database));
            completed.push({path, manifest});
        } catch {
            // Unrecognized, damaged and incomplete files are never retention victims.
        }
    }
    completed.sort((left, right) => Date.parse(right.manifest.createdAt) - Date.parse(left.manifest.createdAt) || right.path.localeCompare(left.path));
    // Only the globally newest completed snapshot prunes. Concurrent older writers
    // cannot delete one another's protected snapshot, and a clock rollback over-retains.
    if (completed[0]?.path !== newest) {
        return;
    }
    for (const item of completed.slice(keep)) {
        const database = join(directory, item.manifest.database);
        try {
            if (await checksum(database) !== item.manifest.sha256) {
                continue;
            }
            await unlink(database);
            await unlink(item.path);
        } catch (error) {
            if (!hasCode(error, 'ENOENT')) {
                throw error;
            }
        }
    }
    await syncDirectory(directory);
}

export async function createBackup(options: BackupOptions): Promise<BackupResult> {
    const keep = options.keep ?? 10;
    if (!Number.isSafeInteger(keep) || keep < 1 || keep > 1000) {
        throw new PublicError('invalid_retention', 'Keep between 1 and 1000 completed backups.');
    }
    const directory = resolve(options.backupDirectory);
    const sourcePath = join(resolve(options.dataDirectory), 'rooms.sqlite');
    try {
        await sourceDatabase(sourcePath);
        await mkdir(directory, {recursive: true, mode: 0o700});
        // Snapshots have unique names. No persistent lock file can strand periodic
        // backups after a crash; retention tolerates concurrent completion/removal.
        return await (async () => {
            const base = `backup-${Date.now()}-${randomUUID()}`;
            const pending = join(directory, `.${base}.pending`);
            const databasePath = join(directory, `${base}.sqlite`);
            const manifestPath = join(directory, `${base}.manifest.json`);
            await writeNewPrivate(pending, '');
            const source = new DatabaseSync(sourcePath, {readOnly: true});
            try {
                await sqliteBackup(source, pending);
            } finally {
                source.close();
            }
            // The backup is a self-contained immutable database, without WAL sidecars.
            const snapshot = new DatabaseSync(pending);
            try {
                snapshot.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
            } finally {
                snapshot.close();
            }
            const schema = inspectSchema(pending);
            await chmod(pending, 0o600);
            const handle = await open(pending, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                await handle.sync();
            } finally {
                await handle.close();
            }
            const manifest: BackupManifest = {
                format: 'pairlobby-relay-backup', schemaVersion: 1, relaySchemaVersion: SCHEMA_VERSION,
                runtimeVersion: RUNTIME_VERSION, database: basename(databasePath),
                sha256: await checksum(pending), createdAt: new Date().toISOString(), ...schema
            };
            await rename(pending, databasePath);
            await syncDirectory(directory);
            const pendingManifest = join(directory, `.${base}.manifest.pending`);
            await writeNewPrivate(pendingManifest, JSON.stringify(manifest, null, 2) + '\n');
            await rename(pendingManifest, manifestPath);
            await syncDirectory(directory);
            try {
                await prune(directory, keep, manifestPath);
            } catch {
                throw new PublicError('retention_incomplete', 'The new backup is durable, but older backups could not all be cleaned up.');
            }
            return {manifest: manifestPath, database: databasePath};
        })();
    } catch (error) {
        if (error instanceof PublicError) {
            throw error;
        }
        throw new PublicError('backup_failed', 'A consistent backup could not be completed. Previous completed backups were preserved.');
    }
}

export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
    const target = resolve(options.dataDirectory);
    let pending: string | undefined;
    try {
        const manifest = await readManifest(options.manifestPath);
        const source = join(dirname(resolve(options.manifestPath)), manifest.database);
        await regular(source);
        if (await checksum(source) !== manifest.sha256) {
            throw new PublicError('backup_corrupt', 'The backup checksum does not match its manifest.');
        }
        const sourceSchema = inspectSchema(source);
        if (sourceSchema.schemaFingerprint !== manifest.schemaFingerprint || sourceSchema.sqliteUserVersion !== manifest.sqliteUserVersion) {
            throw new PublicError('schema_unsupported', 'The backup schema does not match its manifest.');
        }
        await mkdir(target, {recursive: true, mode: 0o700});
        if (!(await lstat(target)).isDirectory()) {
            throw new PublicError('unsafe_destination', 'Restore requires a real, empty directory.');
        }
        return await withExclusiveLock(join(target, '.restore'), async () => {
            if ((await readdir(target)).some((name) => name !== '.restore.lock')) {
                throw new PublicError('destination_not_empty', 'Restore requires an empty directory; existing data is never overwritten.');
            }
            pending = join(target, `.restore-${randomUUID()}.pending`);
            await writeNewPrivate(pending, '');
            await copyIntoPrivateFile(source, pending);
            await chmod(pending, 0o600);
            if (await checksum(pending) !== manifest.sha256) {
                throw new PublicError('backup_corrupt', 'The backup changed while it was being restored.');
            }
            const schema = inspectSchema(pending);
            if (schema.schemaFingerprint !== manifest.schemaFingerprint) {
                throw new PublicError('schema_unsupported', 'The restored database schema did not validate.');
            }
            const file = await open(pending, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                await file.sync();
            } finally {
                await file.close();
            }
            const database = join(target, 'rooms.sqlite');
            // link is atomic and fails if another process created the destination.
            await link(pending, database);
            await unlink(pending);
            pending = undefined;
            await syncDirectory(target);
            return {database, runtimeVersion: manifest.runtimeVersion};
        });
    } catch (error) {
        if (error instanceof PublicError) {
            throw error;
        }
        throw new PublicError('restore_failed', 'The restore could not be completed. Existing database files were not overwritten.');
    } finally {
        if (pending) {
            await unlink(pending).catch((error: unknown) => {
                if (!hasCode(error, 'ENOENT')) {
                    throw new PublicError('restore_cleanup_failed', 'A temporary restore file needs operator cleanup.');
                }
            });
        }
    }
}
