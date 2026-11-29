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
    /** The state this process last read or wrote, even without owning it. */
    private readonly lastSeen = new Map<string, string>();
    /** Paths where a read saw someone else's bytes since the last watcher check. */
    private readonly foreignSeen = new Set<string>();

    recordWrite(fsPath: string, contents: string | Buffer): void {
        this.expected.set(fsPath, hash(contents));
        this.lastSeen.set(fsPath, hash(contents));
    }

    recordDeletion(fsPath: string): void {
        this.expected.set(fsPath, ABSENT);
        this.lastSeen.set(fsPath, ABSENT);
    }

    /**
     * Note bytes this process just read (`undefined` for absence). If they are
     * not what it last wrote, someone else changed the path: the record is
     * forgotten, and the next watcher check reports external even if this
     * process writes again first. So a later revert to the old bytes, or a
     * local mutation that merged the foreign bytes, still triggers a reload.
     */
    observe(fsPath: string, contents: Buffer | undefined): void {
        const state = contents === undefined ? ABSENT : hash(contents);
        // Compare with what this process last wrote, or else last read: a
        // window that never wrote still knows what it is showing.
        const known = this.expected.get(fsPath) ?? this.lastSeen.get(fsPath);
        if (known !== undefined && known !== state) {
            this.markForeign(fsPath);
        }
        this.lastSeen.set(fsPath, state);
    }

    /** A read failed, so whatever is on disk cannot be vouched for. */
    observeUnreadable(fsPath: string): void {
        this.markForeign(fsPath);
    }

    /** True while `fsPath` is exactly as this process last left it. */
    isOwnWrite(fsPath: string): boolean {
        if (this.foreignSeen.delete(fsPath)) {
            this.noteHandled(fsPath);
            return false;
        }
        const expected = this.expected.get(fsPath);
        if (expected === undefined) {
            this.noteHandled(fsPath);
            return false;
        }
        if (currentState(fsPath) === expected) {
            return true;
        }
        this.expected.delete(fsPath);
        this.noteHandled(fsPath);
        return false;
    }

    /** An external change will be reloaded; its bytes are what we will show. */
    private noteHandled(fsPath: string): void {
        const state = currentState(fsPath);
        if (state === undefined) {
            this.lastSeen.delete(fsPath);
        } else {
            this.lastSeen.set(fsPath, state);
        }
    }

    private markForeign(fsPath: string): void {
        this.expected.delete(fsPath);
        this.foreignSeen.add(fsPath);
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
