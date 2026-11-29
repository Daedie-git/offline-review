"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.writeFileAtomic = writeFileAtomic;
exports.removeTemporaries = removeTemporaries;
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const guards_1 = require("./guards");
/**
 * Replace `filePath` so readers and crash recovery see either the old or the
 * new contents, never a truncated file: write a sibling temporary, fsync it,
 * rename it over the target, then fsync the directory where supported.
 */
function writeFileAtomic(filePath, contents, options = {}) {
    const directory = path.dirname(filePath);
    const tempPath = path.join(directory, `${temporaryPrefix(filePath, options.temporaryTag)}${process.pid}.${crypto.randomUUID()}.tmp`);
    const mode = options.mode ?? currentMode(filePath);
    let descriptor;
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
    }
    catch (error) {
        if (descriptor !== undefined) {
            try {
                fs.closeSync(descriptor);
            }
            catch {
                // Preserve the original write failure.
            }
        }
        try {
            fs.unlinkSync(tempPath);
        }
        catch {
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
function removeTemporaries(filePath, temporaryTag) {
    const directory = path.dirname(filePath);
    const prefix = temporaryPrefix(filePath, temporaryTag);
    let names;
    try {
        names = fs.readdirSync(directory);
    }
    catch (error) {
        if ((0, guards_1.isMissing)(error)) {
            return;
        }
        throw error;
    }
    for (const name of names) {
        const match = name.startsWith(prefix)
            ? /^\d+\.([^.]+)\.tmp$/.exec(name.slice(prefix.length))
            : null;
        if (!match || !(0, guards_1.isUuid)(match[1])) {
            continue;
        }
        try {
            fs.unlinkSync(path.join(directory, name));
        }
        catch (error) {
            if (!(0, guards_1.isMissing)(error)) {
                throw error;
            }
        }
    }
}
function temporaryPrefix(filePath, temporaryTag) {
    return `.${path.basename(filePath)}.${temporaryTag ? `${temporaryTag}.` : ''}`;
}
function currentMode(filePath) {
    try {
        return fs.statSync(filePath).mode & 0o7777;
    }
    catch (error) {
        if ((0, guards_1.isMissing)(error)) {
            return undefined;
        }
        throw error;
    }
}
/** Persist a rename's directory entry; Windows cannot open directories for fsync. */
function syncDirectoryBestEffort(directory) {
    let descriptor;
    try {
        descriptor = fs.openSync(directory, 'r');
        fs.fsyncSync(descriptor);
    }
    catch {
        // The rename itself is still atomic; only its durability is weaker.
    }
    finally {
        if (descriptor !== undefined) {
            try {
                fs.closeSync(descriptor);
            }
            catch {
                // Nothing further to preserve.
            }
        }
    }
}
