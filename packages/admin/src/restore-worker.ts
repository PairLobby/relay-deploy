// Explicit one-off restoration into an empty container data volume. Never starts a relay.
import {parseArgs} from 'node:util';
import {restoreBackup} from './backup.js';
import {PublicError} from '../../config/src/index.js';

try {
    const {values} = parseArgs({strict: true, options: {manifest: {type: 'string'}}});
    if (!values.manifest || !/^\/backups\/backup-[0-9]+-[a-f0-9-]{36}\.manifest\.json$/u.test(values.manifest)) {
        throw new PublicError('invalid_backup_manifest', 'Select a completed manifest in the mounted backup directory.');
    }
    const result = await restoreBackup({manifestPath: values.manifest, dataDirectory: '/data'});
    process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
    const safe = error instanceof PublicError ? error : new PublicError('restore_failed', 'The empty-volume restore could not be completed.');
    process.stderr.write(JSON.stringify({error: {code: safe.code, message: safe.message}}) + '\n');
    process.exitCode = 2;
}
