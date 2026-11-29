import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Replace `filePath` so readers and crash recovery see either the old or the
 * new contents, never a truncated file: write a sibling temporary, fsync it,
 * rename it over the target, then fsync the directory where supported.
 */
export function writeFileAtomic(
    filePath: string,
    contents: string,
    mode: number = 0o666
): void {
    const directory = path.dirname(filePath);
    const tempPath = path.join(
        directory,
        `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`
    );
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(tempPath, 'wx', mode);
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
