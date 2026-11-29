"use strict";
/** Shared runtime checks for persisted data and Node errors. No VS Code imports. */
Object.defineProperty(exports, "__esModule", { value: true });
exports.isUuid = isUuid;
exports.isFullObjectId = isFullObjectId;
exports.isRecord = isRecord;
exports.errorMessage = errorMessage;
exports.isMissing = isMissing;
exports.isAlreadyExists = isAlreadyExists;
exports.isProcessDead = isProcessDead;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FULL_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
function isUuid(value) {
    return UUID_PATTERN.test(value);
}
/** A full SHA-1 or SHA-256 Git object ID, never an abbreviation. */
function isFullObjectId(value) {
    return FULL_OBJECT_ID_PATTERN.test(value);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function hasErrorCode(error, code) {
    return error instanceof Error && 'code' in error
        && error.code === code;
}
function isMissing(error) {
    return hasErrorCode(error, 'ENOENT');
}
function isAlreadyExists(error) {
    return hasErrorCode(error, 'EEXIST');
}
/** True only when `pid` provably no longer exists (not merely inaccessible). */
function isProcessDead(pid) {
    try {
        process.kill(pid, 0);
        return false;
    }
    catch (error) {
        return hasErrorCode(error, 'ESRCH');
    }
}
