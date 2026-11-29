import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import {
    CommentFileDiscovery,
    CommentsFile,
    formatReviewLabel,
    getReviewSourceTarget,
    Review,
    ReviewComment,
    ReviewThread,
    ReviewThreadTarget,
} from '../types';
import { ReviewRegistry } from '../services/reviewRegistry';
import { isFullObjectId, isMissing, isRecord, isUuid } from '../util/guards';
import { OwnWriteTracker } from '../util/ownWrites';
import { removeTemporaries, writeFileAtomic } from '../util/atomicWrite';
import { withFileLock } from '../util/fileLock';

/** Temporaries of writers that hold the review lock carry this tag. */
const LOCKED_WRITER_TAG = 'locked';

export class StorageService {
    private readonly ownWrites = new OwnWriteTracker();
    private readonly reviewRevisions = new Map<string, number>();

    constructor(private readonly reviewRegistry: ReviewRegistry) {}

    getReviewRevision(reviewId: string): number {
        return this.reviewRevisions.get(reviewId) ?? 0;
    }

    /** Signal an external watcher event before any debounce delay. */
    markExternalChange(reviewId: string): void {
        if (this.reviewRegistry.getReviewById(reviewId)) {
            this.markReviewChanged(reviewId);
        }
    }

    private markReviewChanged(reviewId: string): void {
        this.reviewRevisions.set(reviewId, this.getReviewRevision(reviewId) + 1);
    }

    /** True when a watcher event for `fsPath` reflects this service's own write. */
    isOwnWrite(fsPath: string): boolean {
        return this.ownWrites.isOwnWrite(fsPath);
    }

    loadComments(): CommentsFile | undefined {
        const review = this.reviewRegistry.getActiveReview();
        return review ? this.loadCommentsForReview(review) : undefined;
    }

    /** Read one UUID-owned comment bucket without changing global active state. */
    loadCommentsForReview(reviewOrId: Review | string): CommentsFile | undefined {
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
                const parsed: unknown = JSON.parse(contents.toString('utf8'));
                if (isCurrentCommentsFile(parsed)) {
                    return parsed;
                }
            }
        } catch {
            // An unreadable file presents an empty in-memory shell and remains
            // untouched until the user explicitly writes to this review.
            this.ownWrites.observeUnreadable(filePath);
        }

        return this.createCommentsShell(review);
    }

    /** Read a comments file (undefined when absent), noting the bytes for watch classification. */
    private readCommentsFile(filePath: string): Buffer | undefined {
        let contents: Buffer | undefined;
        try {
            contents = fs.readFileSync(filePath);
        } catch (error: unknown) {
            if (!isMissing(error)) {
                throw error;
            }
        }
        this.ownWrites.observe(filePath, contents);
        return contents;
    }

    /** Mutations must never replace a present malformed or unsupported file. */
    private loadCommentsForMutation(reviewId: string): CommentsFile {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        const filePath = this.reviewRegistry.getCommentsFilePath(review);
        let contents: Buffer | undefined;
        try {
            contents = this.readCommentsFile(filePath);
            if (contents === undefined) {
                return this.createCommentsShell(review);
            }
            const parsed: unknown = JSON.parse(contents.toString('utf8'));
            if (isCurrentCommentsFile(parsed)) {
                return parsed;
            }
        } catch {
            // Report one stable refusal below without exposing parser details.
        }
        throw new Error(
            'Review comments file is malformed or unsupported; refusing to overwrite it'
        );
    }

    /** Write one explicit UUID-owned bucket without consulting active review state. */
    saveCommentsForReview(reviewId: string, comments: CommentsFile): void {
        this.withReviewLock(reviewId, () => this.writeComments(reviewId, comments));
    }

    /** Callers hold the review lock. */
    private writeComments(reviewId: string, comments: CommentsFile): void {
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
        writeFileAtomic(filePath, serialized, { temporaryTag: LOCKED_WRITER_TAG });
        this.ownWrites.recordWrite(filePath, serialized);
        this.removeLeftoverTemporaries(filePath);
        this.markReviewChanged(reviewId);
    }

    ensureCommentsFileForReview(reviewId: string): void {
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
            writeFileAtomic(filePath, serialized, { temporaryTag: LOCKED_WRITER_TAG });
            this.ownWrites.recordWrite(filePath, serialized);
            this.removeLeftoverTemporaries(filePath);
        });
    }

    deleteCommentsForReview(reviewId: string): boolean {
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
    private removeLeftoverTemporaries(filePath: string): void {
        try {
            removeTemporaries(filePath, LOCKED_WRITER_TAG);
        } catch {
            // Best effort only.
        }
    }

    /**
     * Serialize this review's read-modify-write cycles and deletions across
     * processes. The lock lives beside, not inside, the review directory, so
     * deleting the directory cannot remove a held lock.
     */
    private withReviewLock<T>(reviewId: string, action: () => T): T {
        // Another window may have deleted the review; never write comments
        // for a review that is no longer registered.
        this.reviewRegistry.reloadFromDisk();
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        const reviewsDir = path.dirname(path.dirname(this.reviewRegistry.getCommentsFilePath(review)));
        fs.mkdirSync(reviewsDir, { recursive: true });
        return withFileLock(path.join(reviewsDir, `.${review.id.toLowerCase()}.lock`), action);
    }

    /**
     * Delete a review's comments file, any temporaries a killed writer left
     * (they hold comment text too), and the then-empty review directory.
     * Callers hold the review lock, so no writer's temporary is live.
     * Returns whether a comments file existed.
     */
    private removeCommentsFile(filePath: string): boolean {
        removeTemporaries(filePath, LOCKED_WRITER_TAG);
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

    private createCommentsShell(review: Review): CommentsFile {
        const comparison = getReviewSourceTarget(review);
        return {
            version: 2,
            sourceBranch: comparison.sourceBranch,
            targetBranch: comparison.targetBranch,
            sourceCommit: comparison.sourceCommit,
            targetCommit: comparison.targetCommit,
            threads: [],
        };
    }

    addThread(
        reviewId: string,
        target: ReviewThreadTarget,
        filePath: string,
        startLine: number,
        endLine: number,
        body: string,
        author: string,
        sourceAnchor?: string
    ): ReviewThread {
        const review = this.reviewRegistry.getReviewById(reviewId);
        if (!review) {
            throw new Error(`Offline Review ${reviewId} no longer exists`);
        }
        validateThreadTarget(review, target, filePath);
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);

            const thread: ReviewThread = {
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

    addReplyToThread(
        reviewId: string,
        threadId: string,
        body: string,
        author: string
    ): ReviewComment | undefined {
        if (!this.reviewRegistry.getReviewById(reviewId)) {
            return undefined;
        }
        return this.withReviewLock(reviewId, () => {
            const comments = this.loadCommentsForMutation(reviewId);

            const thread = comments.threads.find(candidate => candidate.id === threadId);
            if (!thread) {
                return undefined;
            }

            const comment: ReviewComment = {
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

    resolveThread(reviewId: string, threadId: string): boolean {
        return this.setThreadState(reviewId, threadId, 'resolved');
    }

    unresolveThread(reviewId: string, threadId: string): boolean {
        return this.setThreadState(reviewId, threadId, 'unresolved');
    }

    private setThreadState(
        reviewId: string,
        threadId: string,
        state: ReviewThread['state']
    ): boolean {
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

    deleteComment(reviewId: string, threadId: string, commentId: string): boolean {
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

    editComment(reviewId: string, threadId: string, commentId: string, newBody: string): boolean {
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

    getAllCommentFiles(): CommentFileDiscovery[] {
        const activeReviewId = this.reviewRegistry.getActiveReview()?.id;
        const files: CommentFileDiscovery[] = [];

        for (const review of this.reviewRegistry.listReviews()) {
            const commentsPath = this.reviewRegistry.getCommentsFilePath(review);
            if (fs.existsSync(commentsPath)) {
                files.push({
                    reviewId: review.id,
                    mode: review.mode,
                    label: formatReviewLabel(review),
                    filePath: commentsPath,
                    isActive: review.id === activeReviewId,
                });
            }
        }

        return files;
    }

    getActiveReviewLabel(): string | undefined {
        const review = this.reviewRegistry.getActiveReview();
        return review ? formatReviewLabel(review) : undefined;
    }
}

function validateThreadTarget(
    review: Review,
    target: ReviewThreadTarget,
    filePath: string
): void {
    if (!filePath || target.filePath !== filePath) {
        throw new Error('Comment target path does not match its thread path');
    }
    if (target.kind === 'git') {
        if (!isFullObjectId(target.ref)
            || (target.side !== undefined
                && target.side !== 'original' && target.side !== 'modified')
            || (review.mode === 'uncommitted' && target.side !== 'original')) {
            throw new Error('Git comments require an immutable target commit and valid review side');
        }
        return;
    }
    if (review.mode === 'branch'
        || target.reviewId !== review.id
        || !isFullObjectId(target.headCommit)
        || !isUuid(target.planId)) {
        throw new Error('Worktree comments require their prepared review and HEAD identity');
    }
}

function isCurrentCommentsFile(value: unknown): value is CommentsFile {
    if (!isRecord(value)
        || value.version !== 2
        || typeof value.sourceBranch !== 'string'
        || typeof value.targetBranch !== 'string'
        || typeof value.sourceCommit !== 'string'
        || typeof value.targetCommit !== 'string'
        || !Array.isArray(value.threads)) {
        return false;
    }
    return value.threads.every(thread => isRecord(thread)
        && typeof thread.id === 'string'
        && typeof thread.filePath === 'string'
        && typeof thread.startLine === 'number'
        && typeof thread.endLine === 'number'
        && (thread.state === 'resolved' || thread.state === 'unresolved')
        && (!Object.prototype.hasOwnProperty.call(thread, 'sourceAnchor')
            || typeof thread.sourceAnchor === 'string')
        && Array.isArray(thread.comments)
        && thread.comments.every(comment => isRecord(comment)
            && typeof comment.id === 'string'
            && typeof comment.body === 'string'
            && typeof comment.author === 'string'
            && typeof comment.timestamp === 'string')
        && isCurrentThreadTarget(thread.target));
}

function isCurrentThreadTarget(value: unknown): value is ReviewThreadTarget {
    if (!isRecord(value) || typeof value.filePath !== 'string') {
        return false;
    }
    return value.kind === 'git'
        ? typeof value.ref === 'string'
            && isFullObjectId(value.ref)
            && (value.side === undefined
                || value.side === 'original' || value.side === 'modified')
        : value.kind === 'worktree'
            && typeof value.reviewId === 'string'
            && isUuid(value.reviewId)
            && typeof value.headCommit === 'string'
            && isFullObjectId(value.headCommit)
            && typeof value.planId === 'string'
            && isUuid(value.planId);
}

