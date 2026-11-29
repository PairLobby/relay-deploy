import {createHash} from 'node:crypto';
import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';
import {issueMemberToken, memberHandle, parseMembers} from '@pairlobby/local-server';
import type {MemberLine} from '@pairlobby/local-server';
import {PublicError} from '../../config/src/index.js';
import {atomicReplacePrivate, canonicalDestination, readPrivateText, withExclusiveLock, writeNewPrivate} from './files.js';

export type MemberSummary = {handle: string; name?: string};
export type MemberListing = {revision: string; members: MemberSummary[]};
export type IssueMemberOptions = {storePath: string; tokenPath: string; handle: string; name?: string; expectedRevision: string};
export type IssueMemberResult = {revision: string; member: MemberSummary; tokenFile: string};
export type RevokeMemberOptions = {storePath: string; handle: string; expectedRevision: string};
type MemberState = {revision: string; entries: MemberLine[]};

function revision(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

function summary(state: MemberState): MemberListing {
    return {revision: state.revision, members: state.entries.map(({handle, name}) => ({handle, ...(name === undefined ? {} : {name})}))};
}

async function readState(path: string): Promise<MemberState> {
    const text = await readPrivateText(path);
    try {
        const parsed = parseMembers(text);
        const entries = [...parsed].map(([tokenSha256, member]) => ({handle: member.handle, ...(member.name === undefined ? {} : {name: member.name}), tokenSha256}));
        entries.sort((left, right) => left.handle < right.handle ? -1 : left.handle === right.handle ? 0 : 1);
        return {revision: revision(text), entries};
    } catch {
        throw new PublicError('invalid_members', 'The member store is invalid. No membership was changed.');
    }
}

function checkedHandle(value: string): string {
    const handle = typeof value === 'string' ? memberHandle(value) : null;
    if (!handle) {
        throw new PublicError('invalid_member', 'Use a supported, non-reserved member handle.');
    }
    return handle;
}

function compare(actual: string, expected: string): void {
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected) || actual !== expected) {
        throw new PublicError('revision_conflict', 'Membership changed. Read the current list and explicitly retry the intended change.');
    }
}

function serialize(entries: MemberLine[]): string {
    return entries.map((entry) => JSON.stringify(entry) + '\n').join('');
}

export async function listMembers(path: string): Promise<MemberListing> {
    return summary(await readState(path));
}

export async function initializeMembers(path: string): Promise<MemberListing> {
    await writeNewPrivate(path, '');
    return {revision: revision(''), members: []};
}

export async function issueMember(options: IssueMemberOptions): Promise<IssueMemberResult> {
    const handle = checkedHandle(options.handle);
    const storeDirectory = await canonicalDestination(dirname(resolve(options.storePath)));
    const tokenPath = await canonicalDestination(resolve(options.tokenPath));
    const tokenLocation = relative(storeDirectory, tokenPath);
    if (!isAbsolute(tokenLocation) && tokenLocation !== '..' && !tokenLocation.startsWith(`..${sep}`)) {
        throw new PublicError('invalid_token_destination', 'Personal credentials must be written outside the mounted member-store directory.');
    }
    return withExclusiveLock(options.storePath, async () => {
        const state = await readState(options.storePath);
        compare(state.revision, options.expectedRevision);
        if (state.entries.some((member) => member.handle === handle)) {
            throw new PublicError('member_exists', 'That member already exists; revoke the old credential before issuing another.');
        }
        let issued;
        try {
            issued = await issueMemberToken(handle, options.name);
            parseMembers(JSON.stringify(issued.line));
        } catch {
            throw new PublicError('invalid_member', 'The member details are invalid. No credential was issued.');
        }
        const entries = [...state.entries, issued.line].sort((left, right) => left.handle < right.handle ? -1 : left.handle === right.handle ? 0 : 1);
        const text = serialize(entries);
        await writeNewPrivate(tokenPath, issued.token + '\n');
        try {
            await atomicReplacePrivate(options.storePath, text);
        } catch {
            // The protected handoff file is retained: replacement may have committed
            // before a filesystem durability error. Never strand an active credential.
            throw new PublicError('membership_write_uncertain', 'The membership write could not be confirmed. Keep the new credential file and inspect the current member list before retrying.');
        }
        return {revision: revision(text), member: {handle: issued.line.handle, ...(issued.line.name === undefined ? {} : {name: issued.line.name})}, tokenFile: tokenPath};
    });
}

export async function revokeMember(options: RevokeMemberOptions): Promise<MemberListing> {
    const handle = checkedHandle(options.handle);
    return withExclusiveLock(options.storePath, async () => {
        const state = await readState(options.storePath);
        compare(state.revision, options.expectedRevision);
        if (!state.entries.some((member) => member.handle === handle)) {
            throw new PublicError('member_not_found', 'That member is not present. No membership was changed.');
        }
        const entries = state.entries.filter((member) => member.handle !== handle);
        const text = serialize(entries);
        try {
            await atomicReplacePrivate(options.storePath, text);
        } catch {
            throw new PublicError('membership_write_uncertain', 'The membership write could not be confirmed. Inspect the current list before retrying.');
        }
        return summary({revision: revision(text), entries});
    });
}
