import * as crypto from 'crypto';
import * as fs from 'fs';
import { isMissing } from './guards';

const ABSENT = 'absent';

/**
 * Recognises file-watcher events caused by this process's own writes.
 *
 * Each record is the exact state (content hash, or absence) this process last
 * left a path in. Writes are synchronous, so a watcher event for a write is
 * handled only after the write finished, and the path's current state either
 * matches the record (our write) or does not (someone else changed it). A
 * mismatch forgets the record, so later bytes that happen to equal our old
 * write are not mistaken for ours after an external change.
 */
export class OwnWriteTracker {
    private readonly expected = new Map<string, string>();

    recordWrite(fsPath: string, contents: string | Buffer): void {
        this.expected.set(fsPath, hash(contents));
    }

    recordDeletion(fsPath: string): void {
        this.expected.set(fsPath, ABSENT);
    }

    /**
     * Note bytes this process just read (`undefined` for absence). If they are
     * not what it last wrote, someone else changed the path, and the record is
     * forgotten: a later revert to the old bytes must count as external, even
     * when its watcher events arrive only after that revert.
     */
    observe(fsPath: string, contents: Buffer | undefined): void {
        const expected = this.expected.get(fsPath);
        if (expected !== undefined
            && expected !== (contents === undefined ? ABSENT : hash(contents))) {
            this.expected.delete(fsPath);
        }
    }

    /** True while `fsPath` is exactly as this process last left it. */
    isOwnWrite(fsPath: string): boolean {
        const expected = this.expected.get(fsPath);
        if (expected === undefined) {
            return false;
        }
        if (currentState(fsPath) === expected) {
            return true;
        }
        this.expected.delete(fsPath);
        return false;
    }
}

function currentState(fsPath: string): string | undefined {
    try {
        return hash(fs.readFileSync(fsPath));
    } catch (error: unknown) {
        // Absence is a state we can own; any other failure is never ours.
        return isMissing(error) ? ABSENT : undefined;
    }
}

function hash(contents: string | Buffer): string {
    return crypto.createHash('sha256').update(contents).digest('hex');
}
