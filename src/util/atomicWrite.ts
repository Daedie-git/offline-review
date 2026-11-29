import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isMissing, isUuid } from './guards';

export interface AtomicWriteOptions {
    /**
     * Permission bits for the file. Without it, an existing file keeps its
     * bits and a new one is created with 0o666 narrowed by the umask.
     */
    readonly mode?: number;
    /**
     * Marks temporaries of writers that hold a shared lock, so
     * removeTemporaries() under that lock never touches temporaries of
     * writers that do not take it (such as an older extension version).
     */
    readonly temporaryTag?: string;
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
        `${temporaryPrefix(filePath, options.temporaryTag)}${process.pid}.${crypto.randomUUID()}.tmp`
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
 * Remove every temporary with `temporaryTag` that writeFileAtomic may have
 * left beside `filePath` (a killed writer's). Only call this while holding the
 * lock that every writer using that tag holds, so none of them can be live.
 */
export function removeTemporaries(filePath: string, temporaryTag: string): void {
    const directory = path.dirname(filePath);
    const prefix = temporaryPrefix(filePath, temporaryTag);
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
            ? /^\d+\.([^.]+)\.tmp$/.exec(name.slice(prefix.length))
            : null;
        if (!match || !isUuid(match[1])) {
            continue;
        }
        try {
            fs.unlinkSync(path.join(directory, name));
        } catch (error: unknown) {
            if (!isMissing(error)) {
                throw error;
            }
        }
    }
}

function temporaryPrefix(filePath: string, temporaryTag?: string): string {
    return `.${path.basename(filePath)}.${temporaryTag ? `${temporaryTag}.` : ''}`;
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
