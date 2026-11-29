import type {DeploymentConfig} from '../../config/src/index.js';
import {parseConfig, RUNTIME_VERSION} from '../../config/src/index.js';

export type DiagnosticCheck = {name: 'health' | 'discovery' | 'runtime'; ok: boolean; status: number | null; message: string};
export type Diagnosis = {ok: boolean; endpoint: string; checks: DiagnosticCheck[]};
type JsonRecord = Record<string, unknown>;
type ProbeDefinition = {name: DiagnosticCheck['name']; path: string; accepts: (value: JsonRecord) => boolean};

export async function boundedJson(response: Response): Promise<JsonRecord | null> {
    if (!response.body) {
        return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
        while (true) {
            const next = await reader.read();
            if (next.done) {
                break;
            }
            bytes += next.value.byteLength;
            if (bytes > 64 * 1024) {
                return null;
            }
            text += decoder.decode(next.value, {stream: true});
        }
        text += decoder.decode();
        const value: unknown = JSON.parse(text);
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
    } catch {
        return null;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export async function diagnose(config: DeploymentConfig): Promise<Diagnosis> {
    const checked = parseConfig(config);
    const definitions: ProbeDefinition[] = [
        {name: 'health', path: '/health', accepts: (value) => value.ready === true && value.service === 'pairlobby-relay'},
        {name: 'discovery', path: '/.well-known/pairlobby.json', accepts: (value) => {
            const login = value.login;
            return login !== null && typeof login === 'object' && !Array.isArray(login) && (login as JsonRecord).mode === 'token';
        }},
        {name: 'runtime', path: '/v1/server', accepts: (value) => {
            const features = value.features;
            return value.protocol === 1 && value.version === RUNTIME_VERSION && Array.isArray(features) && ['create-token', 'token-login', 'member-tokens'].every((feature) => features.includes(feature));
        }}
    ];
    const checks = await Promise.all(definitions.map(async (definition): Promise<DiagnosticCheck> => {
        let status: number | null = null;
        try {
            const response = await fetch(new URL(definition.path, checked.endpoint), {method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000), headers: {accept: 'application/json'}});
            status = response.status;
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                return {name: definition.name, ok: false, status, message: 'The endpoint refused the read-only check or returned a redirect.'};
            }
            const value = await boundedJson(response);
            const ok = value !== null && definition.accepts(value);
            return {name: definition.name, ok, status, message: ok ? 'Expected response received.' : 'The response does not match the required capability contract.'};
        } catch {
            return {name: definition.name, ok: false, status, message: 'The endpoint could not complete the bounded read-only check.'};
        }
    }));
    return {ok: checks.every((check) => check.ok), endpoint: checked.endpoint, checks};
}
