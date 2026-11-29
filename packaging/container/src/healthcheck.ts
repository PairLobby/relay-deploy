#!/usr/bin/env node
//! Container healthcheck: succeeds only while the supervisor reports ready (not starting or draining).
import {boundedJson} from '../../../packages/admin/src/diagnose.js';

const status = process.argv.includes('--status');
const READINESS_URL = `http://127.0.0.1:8081/${status ? 'status' : 'readyz'}`;

try {
    const response = await fetch(READINESS_URL, {redirect: 'error', signal: AbortSignal.timeout(2000)});
    const body = await boundedJson(response);
    if (status) {
        if (!body || !['starting', 'ready', 'draining', 'stopped'].includes(String(body.state)) || !body.backup || typeof body.backup !== 'object' || Array.isArray(body.backup)) {
            process.exit(1);
        }
        const backup = body.backup as Record<string, unknown>;
        const date = (value: unknown): string | null => typeof value === 'string' && value.length <= 32 && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
        const codes = ['backup_failed', 'retention_incomplete', 'backup_corrupt', 'schema_unsupported', 'invalid_backup_file', 'file_write_failed'];
        process.stdout.write(JSON.stringify({
            ready: body.ready === true,
            state: body.state,
            backup: {
                lastSuccessfulBackupAt: date(backup.lastSuccessfulBackupAt),
                lastFailureAt: date(backup.lastFailureAt),
                lastFailureCode: backup.lastFailureCode === null ? null : typeof backup.lastFailureCode === 'string' && codes.includes(backup.lastFailureCode) ? backup.lastFailureCode : 'backup_failed',
                running: backup.running === true
            }
        }) + '\n');
    }
    process.exit(response.status === 200 && body?.ready === true ? 0 : 1);
} catch {
    process.exit(1);
}
