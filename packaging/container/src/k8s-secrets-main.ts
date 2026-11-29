#!/usr/bin/env node
//! `node k8s-secrets-main.js once|watch`: the chart's init container (once) and refresh
//! sidecar (watch). Source, target and key names come from fixed paths and non-secret env.

import {MaterializeError, materializeSecrets, watchSecrets} from './k8s-secrets.js';

const SOURCE = '/run/pairlobby-secret-source';
const TARGET = '/run/pairlobby-secrets';

function log(line: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify({ts: new Date().toISOString(), component: 'secret-materializer', ...line})}\n`);
}

function setting(name: string, fallback: string): string {
    const value = process.env[name]?.trim();
    return value ? value : fallback;
}

const options = {
    sourceDirectory: SOURCE,
    targetDirectory: TARGET,
    keys: {
        createToken: setting('PAIRLOBBY_K8S_CREATE_TOKEN_KEY', 'create-token'),
        members: setting('PAIRLOBBY_K8S_MEMBERS_KEY', 'members.jsonl'),
    },
    targetNames: {
        createToken: setting('PAIRLOBBY_DEPLOY_CREATE_TOKEN_NAME', 'create-token'),
        members: setting('PAIRLOBBY_DEPLOY_MEMBERS_NAME', 'members.jsonl'),
    },
};

const mode = process.argv[2];
if (mode === 'once') {
    try {
        const outcome = await materializeSecrets(options);
        log({level: 'info', event: 'materialized', memberCount: outcome.memberCount});
    } catch (error) {
        log({level: 'error', event: 'materialize-failed', code: error instanceof MaterializeError ? error.code : 'materialize_failed'});
        process.exit(1);
    }
} else if (mode === 'watch') {
    const interval = Number(setting('PAIRLOBBY_K8S_REFRESH_SECONDS', '30'));
    if (!Number.isInteger(interval) || interval < 5 || interval > 3600) {
        log({level: 'error', event: 'bad-settings', code: 'setting_invalid'});
        process.exit(2);
    }
    const controller = new AbortController();
    process.once('SIGTERM', () => controller.abort());
    process.once('SIGINT', () => controller.abort());
    await watchSecrets({...options, intervalMs: interval * 1000, log, signal: controller.signal});
} else {
    log({level: 'error', event: 'bad-settings', code: 'mode_invalid'});
    process.exit(2);
}
