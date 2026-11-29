import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { errorMessage, hasErrorCode, isAlreadyExists, isMissing, isRecord, isUuid } from './guards';

const RETRY_MS = 25;
const TIMEOUT_MS = 1000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

interface LocalIdentity {
    readonly bootId: string;
    readonly pidNamespace: string;
}

interface LockRecord {
    readonly version?: 2;
    readonly pid: number;
    readonly createdAt: number;
    readonly token: string;
    readonly host?: string;
    readonly bootId?: string;
    readonly pidNamespace?: string;
}

/** A held lock is identified by its token; no descriptor stays open. */
interface AcquiredLock {
    readonly token: string;
}

export interface FileLockEntry {
    readonly path: string;
    readonly stat: fs.Stats;
    readonly bytes: Buffer;
    readonly record?: LockRecord;
}

let legacyWarning: (() => void) | undefined;
let warnedLegacy = false;

export function onLegacyFileLock(warn: () => void): () => void {
    legacyWarning = warn;
    return () => { if (legacyWarning === warn) legacyWarning = undefined; };
}

/** Read this process's view each time; an unavailable procfs proves nothing. */
function localIdentity(): LocalIdentity | undefined {
    if (process.platform !== 'linux') return undefined;
    try {
        const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        const namespace = fs.statSync('/proc/self/ns/pid', { bigint: true }).ino;
        if (isUuid(bootId) && namespace > 0n) return { bootId, pidNamespace: namespace.toString() };
    } catch {
        // No proof of a common boot and namespace.
    }
    return undefined;
}

function ownerState(record?: LockRecord): 'live' | 'dead' | 'unknown' {
    if (record?.version !== 2 || !record.bootId || !record.pidNamespace) return 'unknown';
    const local = localIdentity();
    if (!local || local.bootId !== record.bootId || local.pidNamespace !== record.pidNamespace) return 'unknown';
    try {
        process.kill(record.pid, 0);
        return 'live';
    } catch (error: unknown) {
        if (hasErrorCode(error, 'ESRCH')) return 'dead';
        // EPERM means the matching namespace has a process we cannot signal.
        return hasErrorCode(error, 'EPERM') ? 'live' : 'unknown';
    }
}

export function withFileLock<T>(
    lockPath: string,
    action: () => T,
    verifyDirectory: () => void = () => {}
): T {
    return withFileLocks([lockPath], action, verifyDirectory);
}

/** Acquire in caller-supplied order; do not run the action until every lock is held. */
export function withFileLocks<T>(
    paths: readonly string[], action: () => T, verifyDirectory: () => void = () => {}
): T {
    const held: Array<[string, AcquiredLock]> = [];
    try {
        for (const filePath of paths) held.push([filePath, acquire(filePath, verifyDirectory)]);
        verifyDirectory();
        const result = action();
        verifyDirectory();
        return result;
    } finally {
        for (const [filePath, acquired] of held.reverse()) release(filePath, acquired);
    }
}

function createEntry(filePath: string, verifyDirectory: () => void): AcquiredLock {
    const token = crypto.randomUUID();
    verifyDirectory();
    const descriptor = fs.openSync(filePath, 'wx', 0o600);
    try {
        verifyDirectory();
        const record: LockRecord = {
            version: 2, token, pid: process.pid, createdAt: Date.now(), host: os.hostname(), ...localIdentity(),
        };
        fs.writeFileSync(descriptor, `${JSON.stringify(record)}\n`, 'utf8');
        verifyDirectory();
    } catch (error: unknown) {
        try {
            // A failed or partial record write has no trustworthy token.
            // Check the inode before closing the descriptor so it cannot be reused.
            const opened = fs.fstatSync(descriptor, { bigint: true });
            const entry = fs.lstatSync(filePath, { bigint: true });
            if (entry.isFile() && opened.ino !== 0n && opened.ino === entry.ino && opened.dev === entry.dev) {
                fs.unlinkSync(filePath);
            }
        } catch {
            // Preserve the original error; an unprovable entry needs reset.
        } finally {
            try { fs.closeSync(descriptor); } catch { /* Preserve the original error. */ }
        }
        throw error;
    }
    // The record carries the token, so release no longer needs the descriptor;
    // closing it now keeps many held locks (Clear All) within the fd limit.
    try { fs.closeSync(descriptor); } catch { /* The record is written; ownership is by token. */ }
    return { token };
}

function acquire(lockPath: string, verifyDirectory: () => void): AcquiredLock {
    const marker = `${lockPath}.reclaim`;
    const started = Date.now();
    while (true) {
        verifyDirectory();
        retryPendingRelease(marker);
        retryPendingRelease(lockPath);
        if (!inspectEntry(marker)) {
            let acquired: AcquiredLock | undefined;
            try {
                acquired = createEntry(lockPath, verifyDirectory);
            } catch (error: unknown) {
                if (!isAlreadyExists(error)) {
                    throw new Error(`Offline Review storage lock could not be acquired: ${errorMessage(error)}`);
                }
            }
            if (acquired) {
                // A process may have checked the marker before a reclaimer
                // created it and then acquired the lock after the unlink.
                let blocked = true;
                try {
                    blocked = Boolean(inspectEntry(marker));
                } finally {
                    if (blocked) release(lockPath, acquired);
                }
                if (!blocked) return acquired;
            }
            if (tryReclaim(lockPath, marker, verifyDirectory)) continue;
        }
        if (Date.now() - started >= TIMEOUT_MS) {
            const blocking = inspectHeldLock(inspectEntry(marker) ? marker : lockPath);
            throw new Error(`Offline Review storage is busy in another process (${describeFileLock(blocking)}). `
                + 'Retry, or use Offline Review: Reset Storage Lock after stopping all writers.');
        }
        Atomics.wait(sleeper, 0, 0, RETRY_MS);
    }
}

function inspectHeldLock(filePath: string): FileLockEntry | undefined {
    try {
        return inspectFileLock(filePath);
    } catch (error: unknown) {
        // Another account may have made a visible 0600 entry. Exclusive
        // creation still determines availability; no owner can be proven.
        if (hasErrorCode(error, 'EACCES') || hasErrorCode(error, 'EPERM')) return undefined;
        throw error;
    }
}

function tryReclaim(lockPath: string, marker: string, verifyDirectory: () => void): boolean {
    const observed = inspectHeldLock(lockPath)?.record;
    if (!observed || ownerState(observed) !== 'dead') return false;
    let reclaim: AcquiredLock;
    try {
        reclaim = createEntry(marker, verifyDirectory);
    } catch (error: unknown) {
        if (isAlreadyExists(error)) return false;
        throw error;
    }
    try {
        verifyDirectory();
        const current = inspectHeldLock(lockPath)?.record;
        if (!current || current.token !== observed.token || ownerState(current) !== 'dead') return false;
        verifyDirectory();
        fs.unlinkSync(lockPath);
        return true;
    } finally {
        release(marker, reclaim);
    }
}

/**
 * Releases that could not run (for example EMFILE while reading the record),
 * by lock path. The token proves the entry is still ours, so the next acquire
 * of that path in this process retries the release instead of reporting
 * itself as a live, busy owner.
 */
const pendingReleases = new Map<string, string>();

function retryPendingRelease(lockPath: string): void {
    const token = pendingReleases.get(lockPath);
    if (token === undefined) return;
    pendingReleases.delete(lockPath);
    release(lockPath, { token });
}

function release(filePath: string, acquired: AcquiredLock): void {
    // Use a quarantine on release so a replacement is never quietly unlinked.
    let renamed = false;
    try {
        if (inspectFileLock(filePath)?.record?.token !== acquired.token) return;
        const quarantine = `${filePath}.${process.pid}.${crypto.randomUUID()}.quarantine`;
        fs.renameSync(filePath, quarantine);
        renamed = true;
        if (inspectFileLock(quarantine)?.record?.token === acquired.token) {
            fs.unlinkSync(quarantine);
        } else {
            fs.linkSync(quarantine, filePath);
            fs.unlinkSync(quarantine);
        }
    } catch {
        // Best effort after the protected operation. If the entry may still be
        // ours at the lock path, retry on this process's next acquire of it.
        if (!renamed) pendingReleases.set(filePath, acquired.token);
    }
}

function parseLockRecord(bytes: Buffer): LockRecord | undefined {
    try {
        const value: unknown = JSON.parse(bytes.toString('utf8'));
        if (!isRecord(value) || typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0
            || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt) || value.createdAt < 0
            || typeof value.token !== 'string' || !isUuid(value.token)) return undefined;
        if (value.version === 2 && typeof value.host === 'string'
            && (value.bootId === undefined || (typeof value.bootId === 'string' && isUuid(value.bootId)))
            && (value.pidNamespace === undefined || (typeof value.pidNamespace === 'string' && /^[1-9]\d*$/.test(value.pidNamespace)))) {
            return value as unknown as LockRecord;
        }
        if (Object.keys(value).length === 3) return { pid: value.pid, createdAt: value.createdAt, token: value.token };
    } catch {
        // A record that did not finish publishing cannot prove its owner.
    }
    return undefined;
}

function inspectEntry(filePath: string): fs.Stats | undefined {
    try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile()) throw new Error(`Unsafe Offline Review storage lock: ${filePath}`);
        return stat;
    } catch (error: unknown) {
        if (isMissing(error)) return undefined;
        throw error;
    }
}

function sameStat(a: fs.Stats, b: fs.Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Capture an exact regular entry, not just its parsed token. */
export function inspectFileLock(filePath: string): FileLockEntry | undefined {
    const stat = inspectEntry(filePath);
    if (!stat) return undefined;
    try {
        const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        let bytes: Buffer;
        try {
            const opened = fs.fstatSync(descriptor);
            if (!opened.isFile() || !sameStat(stat, opened)) return undefined;
            bytes = fs.readFileSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
        const after = inspectEntry(filePath);
        if (!after || !sameStat(stat, after)) return undefined;
        const record = parseLockRecord(bytes);
        if (record && !record.version && legacyWarning && !warnedLegacy) {
            warnedLegacy = true;
            legacyWarning();
        }
        return { path: filePath, stat, bytes, record };
    } catch (error: unknown) {
        if (isMissing(error)) return undefined;
        throw error;
    }
}

export function describeFileLock(entry?: FileLockEntry): string {
    const record = entry?.record;
    const created = record?.createdAt ?? entry?.stat.mtimeMs;
    const age = created === undefined ? 'unknown' : `${Math.floor(Math.max(0, Date.now() - created) / 1000)}s`;
    return `pid ${record?.pid ?? 'unknown'}, age ${age}, host ${record?.host || 'unknown'}`;
}

/** A live PID on this boot: possibly the owner, possibly a reused PID. */
export function isLiveFileLock(entry: FileLockEntry): boolean {
    return ownerState(entry.record) === 'live';
}

export function refuseLiveFileLock(entry: FileLockEntry): void {
    if (isLiveFileLock(entry)) {
        throw new Error(`Cannot reset a live local storage lock (${describeFileLock(entry)}).`);
    }
}

/** Manual reset requires cooperating writers (including other resets) to be quiescent. */
export function resetFileLocks(entries: readonly FileLockEntry[], allowLive = false): void {
    const verify = (entry: FileLockEntry): void => {
        const current = inspectFileLock(entry.path);
        if (!current || !sameStat(entry.stat, current.stat) || !entry.bytes.equals(current.bytes)) {
            throw new Error(`Storage lock changed since confirmation: ${entry.path}`);
        }
        if (!allowLive) refuseLiveFileLock(current);
    };
    entries.forEach(verify);
    for (const entry of entries) {
        verify(entry);
        fs.unlinkSync(entry.path);
    }
}
