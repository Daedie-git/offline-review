import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isMissing, isUuid } from './guards';

/**
 * A writer holds its temporary for milliseconds. One this old was left by a
 * killed writer, whatever host or PID namespace it ran in.
 */
const ABANDONED_TEMPORARY_AGE_MS = 10 * 60 * 1000;

export interface AtomicWriteOptions {
    /**
     * Permission bits for the file. Without it, an existing file keeps its
     * bits and a new one is created with 0o666 narrowed by the umask.
     */
    readonly mode?: number;
}

/**
 * Replace `filePath` so readers and crash recovery see either the old or the
 * new contents, never a truncated file: write a sibling temporary, fsync it,
 * rename it over the target, then fsync the directory where supported.
 */
export function writeFileAtomic(
    filePath: string,
    contents: string,
    options: AtomicWriteOptions = {}
): void {
    const directory = path.dirname(filePath);
    const tempPath = path.join(
        directory,
        `${temporaryPrefix(filePath)}${process.pid}.${crypto.randomUUID()}.tmp`
    );
    const mode = options.mode ?? currentMode(filePath);
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(tempPath, 'wx', mode ?? 0o666);
        // The umask may have narrowed the requested bits; set them exactly,
        // but only when needed, since some filesystems reject chmod.
        if (mode !== undefined && (fs.fstatSync(descriptor).mode & 0o7777) !== mode) {
            fs.fchmodSync(descriptor, mode);
        }
        fs.writeFileSync(descriptor, contents, 'utf8');
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        fs.renameSync(tempPath, filePath);
    } catch (error: unknown) {
        if (descriptor !== undefined) {
            try {
                fs.closeSync(descriptor);
            } catch {
                // Preserve the original write failure.
            }
        }
        try {
            fs.unlinkSync(tempPath);
        } catch {
            // The temporary file may not have been created.
        }
        throw error;
    }
    syncDirectoryBestEffort(directory);
}

/**
 * Remove temporaries that a killed writer left beside `filePath`. This
 * process's own are never live (its writes are synchronous). Another
 * process's count as abandoned only by age: its process ID may belong to a
 * different host or PID namespace, so it cannot be checked for liveness.
 */
export function removeAbandonedTemporaries(filePath: string): void {
    const directory = path.dirname(filePath);
    const prefix = temporaryPrefix(filePath);
    let names: string[];
    try {
        names = fs.readdirSync(directory);
    } catch (error: unknown) {
        if (isMissing(error)) {
            return;
        }
        throw error;
    }
    for (const name of names) {
        const match = name.startsWith(prefix)
            ? /^(\d+)\.([^.]+)\.tmp$/.exec(name.slice(prefix.length))
            : null;
        if (!match || !isUuid(match[2])) {
            continue;
        }
        const entryPath = path.join(directory, name);
        try {
            if (Number(match[1]) === process.pid
                || Date.now() - fs.lstatSync(entryPath).mtimeMs >= ABANDONED_TEMPORARY_AGE_MS) {
                fs.unlinkSync(entryPath);
            }
        } catch (error: unknown) {
            if (!isMissing(error)) {
                throw error;
            }
        }
    }
}

function temporaryPrefix(filePath: string): string {
    return `.${path.basename(filePath)}.`;
}

function currentMode(filePath: string): number | undefined {
    try {
        return fs.statSync(filePath).mode & 0o7777;
    } catch (error: unknown) {
        if (isMissing(error)) {
            return undefined;
        }
        throw error;
    }
}

/** Persist a rename's directory entry; Windows cannot open directories for fsync. */
function syncDirectoryBestEffort(directory: string): void {
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(directory, 'r');
        fs.fsyncSync(descriptor);
    } catch {
        // The rename itself is still atomic; only its durability is weaker.
    } finally {
        if (descriptor !== undefined) {
            try {
                fs.closeSync(descriptor);
            } catch {
                // Nothing further to preserve.
            }
        }
    }
}
