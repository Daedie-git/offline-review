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
exports.StorageService = void 0;
const fs = __importStar(require("fs"));
const crypto = __importStar(require("crypto"));
const path = __importStar(require("path"));
const types_1 = require("../types");
const guards_1 = require("../util/guards");
const ownWrites_1 = require("../util/ownWrites");
const atomicWrite_1 = require("../util/atomicWrite");
const fileLock_1 = require("../util/fileLock");
/** Temporaries of writers that hold the review lock carry this tag. */
const LOCKED_WRITER_TAG = 'locked';
class StorageService {
    constructor(reviewRegistry) {
        this.reviewRegistry = reviewRegistry;
        this.ownWrites = new ownWrites_1.OwnWriteTracker();
        this.reviewRevisions = new Map();
    }
    getReviewRevision(reviewId) {
        return this.reviewRevisions.get(reviewId) ?? 0;
    }
    /** Signal an external watcher event before any debounce delay. */
    markExternalChange(reviewId) {
        if (this.reviewRegistry.getReviewById(reviewId)) {
            this.markReviewChanged(reviewId);
        }
    }
    markReviewChanged(reviewId) {
        this.reviewRevisions.set(reviewId, this.getReviewRevision(reviewId) + 1);
    }
    /** True when a watcher event for `fsPath` reflects this service's own write. */
    isOwnWrite(fsPath) {
        return this.ownWrites.isOwnWrite(fsPath);
    }
    loadComments() {
        const review = this.reviewRegistry.getActiveReview();
        return review ? this.loadCommentsForReview(review) : undefined;
    }
    /** Read one UUID-owned comment bucket without changing global active state. */
    loadCommentsForReview(reviewOrId) {
        const review = typeof reviewOrId === 'string'
            ? this.reviewRegistry.getReviewById(reviewOrId)
            : reviewOrId;
        if (!review) {
            return undefined;
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        try {
            const contents = this.readCommentsFile(filePath);
            if (contents !== undefined) {
                const parsed = JSON.parse(contents.toString('utf8'));
                if (isCurrentCommentsFile(parsed)) {
                    return parsed;
                }
            }
        }
        catch {
            // An unreadable file presents an empty in-memory shell and remains
            // untouched until the user explicitly writes to this review.
            this.ownWrites.observeUnreadable(filePath);
        }
        return this.createCommentsShell(review);
    }
    /** Read a comments file (undefined when absent), noting the bytes for watch classification. */
    readCommentsFile(filePath) {
        let contents;
        try {
            contents = fs.readFileSync(filePath);
        }
        catch (error) {
            if (!(0, guards_1.isMissing)(error)) {
                throw error;
            }
        }
        this.ownWrites.observe(filePath, contents);
        return contents;
    }
    /** Mutations must never replace a present malformed or unsupported file. */
    loadCommentsForMutation(reviewId) {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        let contents;
        try {
            contents = this.readCommentsFile(filePath);
            if (contents === undefined) {
                return this.createCommentsShell(review);
            }
            const parsed = JSON.parse(contents.toString('utf8'));
            if (isCurrentCommentsFile(parsed)) {
                return parsed;
            }
        }
        catch {
            // Report one stable refusal below without exposing parser details.
        }
        throw new Error('Review comments file is malformed or unsupported; refusing to overwrite it');
    }
    /** Write one explicit UUID-owned bucket without consulting active review state. */
    saveCommentsForReview(reviewId, comments) {
        this.withReviewLock(reviewId, () => this.writeComments(reviewId, comments));
    }
    /** Callers hold the review lock. */
    writeComments(reviewId, comments) {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        // Empty comments remove only this review's UUID-owned file/directory.
        if (comments.threads.length === 0) {
            this.removeCommentsFile(filePath);
            this.markReviewChanged(reviewId);
            return;
        }
        const reviewDir = path.dirname(filePath);
        fs.mkdirSync(reviewDir, { recursive: true });
        const serialized = JSON.stringify(comments, null, 2);
        (0, atomicWrite_1.writeFileAtomic)(filePath, serialized, { temporaryTag: LOCKED_WRITER_TAG });
        this.ownWrites.recordWrite(filePath, serialized);
        this.removeLeftoverTemporaries(filePath);
        this.markReviewChanged(reviewId);
    }
    ensureCommentsFileForReview(reviewId) {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            return;
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        if (fs.existsSync(filePath)) {
            return;
        }
        this.withReviewLock(reviewId, () => {
            if (fs.existsSync(filePath)) {
                return;
            }
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const serialized = JSON.stringify(this.createCommentsShell(review), null, 2);
            (0, atomicWrite_1.writeFileAtomic)(filePath, serialized, { temporaryTag: LOCKED_WRITER_TAG });
            this.ownWrites.recordWrite(filePath, serialized);
            this.removeLeftoverTemporaries(filePath);
        });
    }
    deleteCommentsForReview(reviewId) {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            return false;
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        if (!this.withReviewLock(reviewId, () => this.removeCommentsFile(filePath))) {
            return false;
        }
        this.markReviewChanged(reviewId);
        return true;
    }
    /**
     * After a committed write, drop a killed writer's leftover temporary. The
     * write already succeeded, so a cleanup failure must not be reported as
     * its failure; the next write or deletion tries again.
     */
    removeLeftoverTemporaries(filePath) {
        try {
            (0, atomicWrite_1.removeTemporaries)(filePath, LOCKED_WRITER_TAG);
        }
        catch {
            // Best effort only.
        }
    }
    /**
     * Serialize this review's read-modify-write cycles and deletions across
     * processes. The lock lives beside, not inside, the review directory, so
     * deleting the directory cannot remove a held lock.
     */
    withReviewLock(reviewId, action) {
        // Another window may have deleted the review; never write comments
        // for a review that is no longer registered.
        this.reviewRegistry.reloadFromDisk();
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        const reviewsDir = path.dirname(path.dirname(this.reviewRegistry.getCommentsFilePath(review)));
        fs.mkdirSync(reviewsDir, { recursive: true });
        return (0, fileLock_1.withFileLock)(path.join(reviewsDir, `.${review.id.toLowerCase()}.lock`), action);
    }
    /**
     * Delete a review's comments file, any temporaries a killed writer left
     * (they hold comment text too), and the then-empty review directory.
     * Callers hold the review lock, so no writer's temporary is live.
     * Returns whether a comments file existed.
     */
    removeCommentsFile(filePath) {
        (0, atomicWrite_1.removeTemporaries)(filePath, LOCKED_WRITER_TAG);
        const existed = fs.existsSync(filePath);
        if (existed) {
            fs.unlinkSync(filePath);
            this.ownWrites.recordDeletion(filePath);
        }
        const reviewDir = path.dirname(filePath);
        if (fs.existsSync(reviewDir) && fs.readdirSync(reviewDir).length === 0) {
            fs.rmdirSync(reviewDir);
        }
        return existed;
    }
    createCommentsShell(review) {
        const comparison = (0, types_1.getReviewSourceTarget)(review);
        return {
            version: 2,
            sourceBranch: comparison.sourceBranch,
            targetBranch: comparison.targetBranch,
            sourceCommit: comparison.sourceCommit,
            targetCommit: comparison.targetCommit,
            threads: [],
        };
    }
    addThread(reviewId, target, filePath, startLine, endLine, body, author, sourceAnchor) {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        validateThreadTarget(review, target, filePath);
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);
            const thread = {
                id: crypto.randomUUID(),
                filePath,
                startLine,
                endLine,
                state: 'unresolved',
                comments: [{
                        id: crypto.randomUUID(),
                        body,
                        author,
                        timestamp: new Date().toISOString(),
                    }],
                ...(sourceAnchor === undefined ? {} : { sourceAnchor }),
                target,
            };
            comments.threads.push(thread);
            this.writeComments(reviewId, comments);
            return thread;
        });
    }
    addReplyToThread(reviewId, threadId, body, author) {
        if (!this.reviewRegistry.getReviewById(reviewId)) {
            return undefined;
        }
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);
            const thread = comments.threads.find(candidate => candidate.id === threadId);
            if (!thread) {
                return undefined;
            }
            const comment = {
                id: crypto.randomUUID(),
                body,
                author,
                timestamp: new Date().toISOString(),
            };
            thread.comments.push(comment);
            this.writeComments(reviewId, comments);
            return comment;
        });
    }
    resolveThread(reviewId, threadId) {
        return this.setThreadState(reviewId, threadId, 'resolved');
    }
    unresolveThread(reviewId, threadId) {
        return this.setThreadState(reviewId, threadId, 'unresolved');
    }
    setThreadState(reviewId, threadId, state) {
        if (!this.reviewRegistry.getReviewById(reviewId)) {
            return false;
        }
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);
            const thread = comments.threads.find(candidate => candidate.id === threadId);
            if (!thread) {
                return false;
            }
            thread.state = state;
            this.writeComments(reviewId, comments);
            return true;
        });
    }
    deleteComment(reviewId, threadId, commentId) {
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);
            if (!comments || !this.reviewRegistry.getReviewById(reviewId)) {
                return false;
            }
            const thread = comments.threads.find(candidate => candidate.id === threadId);
            if (!thread || !thread.comments.some(comment => comment.id === commentId)) {
                return false;
            }
            thread.comments = thread.comments.filter(comment => comment.id !== commentId);
            if (thread.comments.length === 0) {
                comments.threads = comments.threads.filter(candidate => candidate.id !== threadId);
            }
            this.writeComments(reviewId, comments);
            return true;
        });
    }
    editComment(reviewId, threadId, commentId, newBody) {
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);
            if (!comments || !this.reviewRegistry.getReviewById(reviewId)) {
                return false;
            }
            const thread = comments.threads.find(candidate => candidate.id === threadId);
            const comment = thread?.comments.find(candidate => candidate.id === commentId);
            if (!comment) {
                return false;
            }
            comment.body = newBody;
            comment.timestamp = new Date().toISOString();
            this.writeComments(reviewId, comments);
            return true;
        });
    }
    getAllCommentFiles() {
        const activeReviewId = this.reviewRegistry.getActiveReview()?.id;
        const files = [];
        for (const review of this.reviewRegistry.listReviews()) {
            const commentsPath = this.reviewRegistry.getCommentsFilePath(review);
            if (fs.existsSync(commentsPath)) {
                files.push({
                    reviewId: review.id,
                    mode: review.mode,
                    label: (0, types_1.formatReviewLabel)(review),
                    filePath: commentsPath,
                    isActive: review.id === activeReviewId,
                });
            }
        }
        return files;
    }
    getActiveReviewLabel() {
        const review = this.reviewRegistry.getActiveReview();
        return review ? (0, types_1.formatReviewLabel)(review) : undefined;
    }
}
exports.StorageService = StorageService;
function validateThreadTarget(review, target, filePath) {
    if (!filePath || target.filePath !== filePath) {
        throw new Error('Comment target path does not match its thread path');
    }
    if (target.kind === 'git') {
        if (!(0, guards_1.isFullObjectId)(target.ref)
            || (target.side !== undefined
                && target.side !== 'original' && target.side !== 'modified')
            || (review.mode === 'uncommitted' && target.side !== 'original')) {
            throw new Error('Git comments require an immutable target commit and valid review side');
        }
        return;
    }
    if (review.mode === 'branch'
        || target.reviewId !== review.id
        || !(0, guards_1.isFullObjectId)(target.headCommit)
        || !(0, guards_1.isUuid)(target.planId)) {
        throw new Error('Worktree comments require their prepared review and HEAD identity');
    }
}
function isCurrentCommentsFile(value) {
    if (!(0, guards_1.isRecord)(value)
        || value.version !== 2
        || typeof value.sourceBranch !== 'string'
        || typeof value.targetBranch !== 'string'
        || typeof value.sourceCommit !== 'string'
        || typeof value.targetCommit !== 'string'
        || !Array.isArray(value.threads)) {
        return false;
    }
    return value.threads.every(thread => (0, guards_1.isRecord)(thread)
        && typeof thread.id === 'string'
        && typeof thread.filePath === 'string'
        && typeof thread.startLine === 'number'
        && typeof thread.endLine === 'number'
        && (thread.state === 'resolved' || thread.state === 'unresolved')
        && (!Object.prototype.hasOwnProperty.call(thread, 'sourceAnchor')
            || typeof thread.sourceAnchor === 'string')
        && Array.isArray(thread.comments)
        && thread.comments.every(comment => (0, guards_1.isRecord)(comment)
            && typeof comment.id === 'string'
            && typeof comment.body === 'string'
            && typeof comment.author === 'string'
            && typeof comment.timestamp === 'string')
        && isCurrentThreadTarget(thread.target));
}
function isCurrentThreadTarget(value) {
    if (!(0, guards_1.isRecord)(value) || typeof value.filePath !== 'string') {
        return false;
    }
    return value.kind === 'git'
        ? typeof value.ref === 'string'
            && (0, guards_1.isFullObjectId)(value.ref)
            && (value.side === undefined
                || value.side === 'original' || value.side === 'modified')
        : value.kind === 'worktree'
            && typeof value.reviewId === 'string'
            && (0, guards_1.isUuid)(value.reviewId)
            && typeof value.headCommit === 'string'
            && (0, guards_1.isFullObjectId)(value.headCommit)
            && typeof value.planId === 'string'
            && (0, guards_1.isUuid)(value.planId);
}
