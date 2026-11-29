import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isMissing, isProcessDead } from './guards';

/**
 * Replace `filePath` so readers and crash recovery see either the old or the
 * new contents, never a truncated file: write a sibling temporary, fsync it,
 * rename it over the target, then fsync the directory where supported.
 *
 * An existing file keeps its permission bits; `newFileMode` applies only when
 * the file is created (and is narrowed by the umask, like any new file).
 */
export function writeFileAtomic(
    filePath: string,
    contents: string,
    newFileMode: number = 0o666
): void {
    const directory = path.dirname(filePath);
    const tempPath = path.join(
        directory,
        `${temporaryPrefix(filePath)}${process.pid}.${crypto.randomUUID()}.tmp`
    );
    const existingMode = currentMode(filePath);
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(tempPath, 'wx', existingMode ?? newFileMode);
        if (existingMode !== undefined) {
            fs.fchmodSync(descriptor, existingMode);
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
 * Remove temporaries that a killed writer left beside `filePath`. A temporary
 * belongs to its writer's process ID; it is abandoned when that process is
 * gone, or is this process (whose writes are synchronous, so none is live).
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
            ? /^(\d+)\.[0-9a-f-]{36}\.tmp$/i.exec(name.slice(prefix.length))
            : null;
        if (!match) {
            continue;
        }
        const pid = Number(match[1]);
        if (pid === process.pid || isProcessDead(pid)) {
            try {
                fs.unlinkSync(path.join(directory, name));
            } catch (error: unknown) {
                if (!isMissing(error)) {
                    throw error;
                }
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
