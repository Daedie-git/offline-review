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
exports.OwnWriteTracker = void 0;
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const guards_1 = require("./guards");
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
class OwnWriteTracker {
    constructor() {
        this.expected = new Map();
        /** The state this process last read or wrote, even without owning it. */
        this.lastSeen = new Map();
        /** Paths where a read saw someone else's bytes since the last watcher check. */
        this.foreignSeen = new Set();
    }
    recordWrite(fsPath, contents) {
        this.expected.set(fsPath, hash(contents));
        this.lastSeen.set(fsPath, hash(contents));
    }
    recordDeletion(fsPath) {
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
    observe(fsPath, contents) {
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
    observeUnreadable(fsPath) {
        this.markForeign(fsPath);
    }
    /** True while `fsPath` is exactly as this process last left it. */
    isOwnWrite(fsPath) {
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
    noteHandled(fsPath) {
        const state = currentState(fsPath);
        if (state === undefined) {
            this.lastSeen.delete(fsPath);
        }
        else {
            this.lastSeen.set(fsPath, state);
        }
    }
    markForeign(fsPath) {
        this.expected.delete(fsPath);
        this.foreignSeen.add(fsPath);
    }
}
exports.OwnWriteTracker = OwnWriteTracker;
function currentState(fsPath) {
    try {
        return hash(fs.readFileSync(fsPath));
    }
    catch (error) {
        // Absence is a state we can own; any other failure is never ours.
        return (0, guards_1.isMissing)(error) ? ABSENT : undefined;
    }
}
function hash(contents) {
    return crypto.createHash('sha256').update(contents).digest('hex');
}
