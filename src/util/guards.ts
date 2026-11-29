/** Shared runtime checks for persisted data and Node errors. No VS Code imports. */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FULL_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function isUuid(value: string): boolean {
    return UUID_PATTERN.test(value);
}

/** A full SHA-1 or SHA-256 Git object ID, never an abbreviation. */
export function isFullObjectId(value: string): boolean {
    return FULL_OBJECT_ID_PATTERN.test(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function hasErrorCode(error: unknown, code: string): boolean {
    return error instanceof Error && 'code' in error
        && (error as NodeJS.ErrnoException).code === code;
}

export function isMissing(error: unknown): boolean {
    return hasErrorCode(error, 'ENOENT');
}

export function isAlreadyExists(error: unknown): boolean {
    return hasErrorCode(error, 'EEXIST');
}

/** True only when `pid` provably no longer exists (not merely inaccessible). */
export function isProcessDead(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error: unknown) {
        return hasErrorCode(error, 'ESRCH');
    }
}
