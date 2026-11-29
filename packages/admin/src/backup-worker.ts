// Runs inside the relay container so SQLite WAL readers share the writer's OS and filesystem.
import {parseArgs} from 'node:util';
import {createBackup} from './backup.js';
import {PublicError, RUNTIME_VERSION} from '../../config/src/index.js';

try {
    const {values} = parseArgs({strict: true, options: {keep: {type: 'string'}}});
    const result = await createBackup({dataDirectory: '/data', backupDirectory: '/backups', keep: Number(values.keep ?? 10)});
    process.stdout.write(JSON.stringify({...result, runtimeVersion: RUNTIME_VERSION}) + '\n');
} catch (error) {
    const safe = error instanceof PublicError ? error : new PublicError('backup_failed', 'The in-container backup could not be completed.');
    process.stderr.write(JSON.stringify({error: {code: safe.code, message: safe.message}}) + '\n');
    process.exitCode = 2;
}
