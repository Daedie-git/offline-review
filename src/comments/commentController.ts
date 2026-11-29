import * as vscode from 'vscode';
import { AuthorIdentity } from '../authorIdentity';
import { OnCommentsCommit, StorageService } from '../storage/storageService';
import {
    DiffPlan,
    PreparedReviewCommentState,
    ReviewComment,
    ReviewThread,
    ReviewThreadProjection,
    ReviewThreadTarget,
} from '../types';
import { getDiffDocumentUri } from '../git/gitService';
import { isEffectiveReviewProjection, ReviewAnchorResolver } from './reviewAnchorResolver';
import { commentBodyText, findOpenDocument } from '../util/editor';

interface ThreadData {
    readonly reviewId: string;
    readonly threadId: string;
    readonly filePath: string;
    readonly targetUri: string;
}

interface ManagedCommentThread extends vscode.CommentThread {
    __threadData?: ThreadData;
    __savedThread?: ReviewThread;
}

interface CommentWithParent extends vscode.Comment {
    parent?: vscode.CommentThread;
    thread?: vscode.CommentThread;
}

interface CommentIdentity {
    readonly reviewId: string;
    readonly threadId: string;
    readonly commentId: string;
}

/** Stable ids mirrored onto the comment for hosts that re-wrap objects. */
interface IdentifiedComment extends vscode.Comment {
    __offlineReviewId?: string;
    __offlineThreadId?: string;
    __offlineCommentId?: string;
}

const STALE_COMMENT = 'The comment is stale or no longer available';

export class ReviewCommentController {
    private readonly controller: vscode.CommentController;
    private readonly threads = new Map<string, ManagedCommentThread>();
    private readonly collapseStates = new Map<string, vscode.CommentThreadCollapsibleState>();
    private readonly commentIdentities = new WeakMap<vscode.Comment, CommentIdentity>();
    private readonly reviewableFiles = new Set<string>();
    private readonly originalSideFiles = new Set<string>();
    private activePlan: DiffPlan | undefined;

    constructor(
        private readonly storageService: StorageService,
        private readonly anchorResolver?: ReviewAnchorResolver,
        private readonly authorIdentity: AuthorIdentity = new AuthorIdentity()
    ) {
        this.controller = vscode.comments.createCommentController(
            'localPrReview',
            'Offline Review'
        );

        this.controller.commentingRangeProvider = {
            provideCommentingRanges: (document: vscode.TextDocument): vscode.Range[] => {
                const plan = this.activePlan;
                if (document.uri.scheme !== 'git-local-review' || !plan) {
                    // New threads are authored only on plan-identified virtual
                    // targets. A file:// URI cannot retain pending ownership
                    // across a review switch, so accepting it could write into
                    // the newly active review by accident.
                    return [];
                }

                const filePath = uriFilePath(document.uri);
                if (!this.reviewableFiles.has(filePath)
                    || document.uri.toString() !== this.currentTargetUri(plan, filePath).toString()) {
                    return [];
                }

                const lastLine = Math.max(0, document.lineCount - 1);
                const endColumn = document.lineAt(lastLine).range.end.character;
                return [new vscode.Range(0, 0, lastLine, endColumn)];
            },
        };
        this.controller.options = {
            prompt: 'Add Offline Review comment',
            placeHolder: 'Comment for the active Offline Review mode',
        };
    }

    setReviewableFiles(
        filePaths: readonly string[],
        originalSideFilePaths: readonly string[] = []
    ): void {
        this.reviewableFiles.clear();
        this.originalSideFiles.clear();
        for (const filePath of filePaths) {
            this.reviewableFiles.add(filePath);
        }
        for (const filePath of originalSideFilePaths) {
            if (this.reviewableFiles.has(filePath)) {
                this.originalSideFiles.add(filePath);
            }
        }
    }

    async pickFileComment(uri: vscode.Uri): Promise<vscode.CommentThread | undefined> {
        const candidates = [...this.threads.entries()]
            .filter(([, thread]) => thread.uri.toString() === uri.toString() && thread.range)
            .sort(([, left], [, right]) => left.range!.start.line - right.range!.start.line)
            .map(([key, thread]) => {
                const body = thread.comments[0]?.body;
                return {
                    label: (typeof body === 'string' ? body : body?.value ?? '')
                        .replace(/\s+/g, ' ').trim() || 'Comment',
                    description: `Line ${thread.range!.start.line + 1} - ${
                        thread.state === vscode.CommentThreadState.Resolved ? 'resolved' : 'unresolved'
                    }`,
                    key,
                    thread,
                };
            });
        if (candidates.length === 0) {
            vscode.window.showInformationMessage('No review comments anchored in this file.');
            return undefined;
        }
        const selected = await vscode.window.showQuickPick(candidates, {
            placeHolder: 'Jump to a comment in this file',
            matchOnDescription: true,
        });
        // A refresh or review deletion can replace the threads while the picker is open.
        return selected && this.threads.get(selected.key) === selected.thread
            ? selected.thread
            : undefined;
    }

    private currentTargetUri(plan: DiffPlan, filePath: string): vscode.Uri {
        const original = this.originalSideFiles.has(filePath);
        return getDiffDocumentUri(
            original ? plan.left : plan.right,
            filePath,
            original ? 'original' : 'modified',
            plan.reviewId,
            plan.worktreeRoot
        );
    }

    /** Load one file's threads only on its exact reviewable diff side. */
    loadThreadsForFile(targetUri: vscode.Uri, filePath: string, plan: DiffPlan | undefined = this.activePlan): void {
        if (plan) {
            if (this.activePlan !== plan) {
                return;
            }
            const expected = this.currentTargetUri(plan, filePath);
            if (targetUri.toString() !== expected.toString()) {
                return;
            }
            this.activePlan = plan;
        }

        if (!plan) {
            return;
        }
        const state = this.anchorResolver?.getAppliedState(plan);
        if (!state) {
            return;
        }
        for (const projection of state.projections) {
            if (!isEffectiveReviewProjection(projection)
                || projection.thread.filePath !== filePath
                || projection.currentPlanUri !== targetUri.toString()) {
                continue;
            }
            const key = threadKey(projection.thread.id, targetUri);
            this.createVscodeThread(plan.reviewId, targetUri, projection, key);
        }
    }

    /**
     * Replace all loaded threads using the exact target document in a prepared
     * plan. No branch equality or checked-out-branch inference is performed.
     */
    loadAllThreads(plan?: DiffPlan, preparedState?: PreparedReviewCommentState): void {
        if (!plan || this.activePlan?.reviewId !== plan.reviewId) {
            this.clearAllThreads();
        } else {
            this.rememberCollapseStates();
            this.disposeRenderedThreads();
        }
        this.activePlan = plan;
        if (plan) this.reconcileProjections(plan, preparedState);
    }

    /** Update the current view without recreating threads on each text-document change. */
    reconcileProjections(plan: DiffPlan, preparedState?: PreparedReviewCommentState): void {
        const state = preparedState ?? this.anchorResolver?.getAppliedState(plan);
        if (!state
            || state.plan.reviewId !== plan.reviewId
            || (this.anchorResolver
                && this.anchorResolver.getAppliedState(plan) !== state)) {
            this.clearAllThreads();
            return;
        }
        this.rememberCollapseStates();
        const retained = new Set<string>();
        const savedIds = new Set<string>();
        for (const projection of state.projections) {
            savedIds.add(projection.thread.id);
            if (!isEffectiveReviewProjection(projection)
                || projection.effectiveStartLine === undefined
                || projection.effectiveEndLine === undefined
                || !projection.currentPlanUri) {
                continue;
            }
            const targetUri = vscode.Uri.parse(projection.currentPlanUri);
            const key = threadKey(projection.thread.id, targetUri);
            retained.add(key);
            this.createVscodeThread(plan.reviewId, targetUri, projection, key);
        }
        for (const [key, thread] of this.threads) {
            if (!retained.has(key)) {
                thread.dispose();
                this.threads.delete(key);
            }
        }
        for (const id of this.collapseStates.keys()) {
            if (!savedIds.has(id)) this.collapseStates.delete(id);
        }
    }

    /** Capture ownership before opening any delayed new-comment UI. */
    captureNewThreadReviewId(uri: vscode.Uri, filePath: string): string {
        return this.requireCurrentCommentTarget(uri, filePath).reviewId;
    }

    async createThread(
        uri: vscode.Uri,
        range: vscode.Range,
        text: string,
        filePath: string,
        existingThread?: vscode.CommentThread,
        expectedReviewId?: string,
        capturedDocument?: vscode.TextDocument
    ): Promise<void> {
        const plan = this.requireCurrentCommentTarget(uri, filePath);
        if (expectedReviewId && plan.reviewId !== expectedReviewId) {
            throw new Error('The active review changed before the comment was submitted');
        }
        const side = this.originalSideFiles.has(filePath) ? 'original' : 'modified';
        const target = targetFromPlan(plan, filePath, side);
        const document = capturedDocument
            ?? findOpenDocument(uri)
            ?? await vscode.workspace.openTextDocument(uri);
        const currentPlan = this.requireCurrentCommentTarget(uri, filePath);
        if (currentPlan !== plan
            || (expectedReviewId && currentPlan.reviewId !== expectedReviewId)
            || document.uri.toString() !== uri.toString()) {
            throw new Error('The active review changed before the comment was submitted');
        }
        if (range.start.line < 0 || range.end.line < range.start.line
            || range.end.line >= document.lineCount) {
            throw new Error('The selected review comment range is no longer valid');
        }
        const sourceAnchor = anchorFromDocument(document, range.start.line, range.end.line);
        this.persistMutation(plan.reviewId, onCommit => {
            const savedThread = this.storageService.addThread(
                plan.reviewId, target, filePath, range.start.line, range.end.line,
                text, this.authorIdentity.get(), sourceAnchor, onCommit
            );
            const projection = projectionForNewThread(plan, savedThread, uri, side);
            const key = threadKey(savedThread.id, uri);
            if (existingThread) {
                if (target.kind === 'worktree' && this.anchorResolver && !findOpenDocument(uri)) {
                    existingThread.dispose();
                } else {
                    this.populateThread(existingThread as ManagedCommentThread, plan.reviewId, savedThread, key);
                    existingThread.range = new vscode.Range(range.start.line, 0, range.end.line, 0);
                }
            } else if (!this.anchorResolver) {
                this.createVscodeThread(plan.reviewId, uri, projection, key);
            }
            return projection;
        }, { created: projection => projection });
    }

    private requireCurrentCommentTarget(uri: vscode.Uri, filePath: string): DiffPlan {
        const plan = this.activePlan;
        if (!plan) {
            throw new Error('No prepared review is active');
        }
        if (uri.scheme === 'git-local-review') {
            const expected = this.currentTargetUri(plan, filePath);
            if (!this.reviewableFiles.has(filePath)
                || uri.toString() !== expected.toString()) {
                throw new Error('Comments can only be added to the prepared diff target');
            }
        } else {
            throw new Error('Comments can only be added to the prepared diff target');
        }
        return plan;
    }

    private populateThread(
        thread: ManagedCommentThread,
        reviewId: string,
        savedThread: ReviewThread,
        key: string
    ): void {
        this.removeOtherUris(savedThread.id, key);
        thread.comments = this.toVscodeComments(reviewId, savedThread);
        thread.__savedThread = savedThread;
        thread.canReply = true;
        thread.collapsibleState = this.collapseStates.get(savedThread.id) ?? vscode.CommentThreadCollapsibleState.Expanded;
        this.applyThreadState(thread, savedThread);
        thread.__threadData = {
            reviewId,
            threadId: savedThread.id,
            filePath: savedThread.filePath,
            targetUri: thread.uri.toString(),
        };
        this.threads.set(key, thread);
    }

    private createVscodeThread(
        reviewId: string,
        uri: vscode.Uri,
        projection: ReviewThreadProjection,
        key: string = projection.thread.id
    ): ManagedCommentThread {
        const savedThread = projection.thread;
        const startLine = projection.effectiveStartLine;
        const endLine = projection.effectiveEndLine;
        if (startLine === undefined || endLine === undefined) {
            throw new Error('Cannot render a review comment without an effective range');
        }
        const existing = this.threads.get(key);
        if (existing) {
            if (existing.__savedThread !== savedThread) {
                this.reconcileComments(existing, reviewId, savedThread);
            }
            existing.range = new vscode.Range(startLine, 0, endLine, 0);
            this.applyThreadState(existing, savedThread);
            existing.__threadData = {
                reviewId,
                threadId: savedThread.id,
                filePath: savedThread.filePath,
                targetUri: uri.toString(),
            };
            return existing;
        }

        const range = new vscode.Range(startLine, 0, endLine, 0);
        const thread = this.controller.createCommentThread(uri, range, []) as ManagedCommentThread;
        this.populateThread(thread, reviewId, savedThread, key);
        return thread;
    }

    private removeOtherUris(threadId: string, retainedKey: string): void {
        for (const [key, thread] of [...this.threads.entries()]) {
            if (key !== retainedKey && thread.__threadData?.threadId === threadId) {
                thread.dispose();
                this.threads.delete(key);
            }
        }
    }

    private applyThreadState(thread: vscode.CommentThread, savedThread: ReviewThread): void {
        const resolved = savedThread.state === 'resolved';
        thread.state = resolved
            ? vscode.CommentThreadState.Resolved
            : vscode.CommentThreadState.Unresolved;
        thread.label = resolved ? 'Resolved' : undefined;
        thread.contextValue = resolved ? 'resolved' : 'unresolved';
    }

    private reconcileComments(thread: ManagedCommentThread, reviewId: string, saved: ReviewThread): void {
        const previous = new Map(thread.__savedThread?.comments.map(comment => [comment.id, comment]));
        const rendered = new Map(thread.comments.map(comment => [this.resolveCommentIdentity(comment, thread.__threadData)?.commentId, comment]));
        thread.comments = saved.comments.map(comment => {
            const old = previous.get(comment.id);
            const existing = rendered.get(comment.id);
            // Compare persisted values, not the editor's possibly unsubmitted body.
            return existing && old?.body === comment.body && old.author === comment.author && old.timestamp === comment.timestamp
                ? existing : this.toVscodeComment(reviewId, saved.id, comment);
        });
        thread.__savedThread = saved;
    }

    private toVscodeComments(reviewId: string, thread: ReviewThread): vscode.Comment[] {
        return thread.comments.map(comment =>
            this.toVscodeComment(reviewId, thread.id, comment)
        );
    }

    private toVscodeComment(
        reviewId: string,
        threadId: string,
        comment: ReviewComment
    ): vscode.Comment {
        const identity: CommentIdentity = {
            reviewId,
            threadId,
            commentId: comment.id,
        };
        const rendered: IdentifiedComment = {
            body: new vscode.MarkdownString(comment.body),
            author: { name: comment.author },
            mode: vscode.CommentMode.Preview,
            contextValue: 'canEdit',
            timestamp: new Date(comment.timestamp),
            label: undefined,
            __offlineReviewId: reviewId,
            __offlineThreadId: threadId,
            __offlineCommentId: comment.id,
        };
        this.commentIdentities.set(rendered, identity);
        return rendered;
    }

    private resolveCommentIdentity(
        comment: vscode.Comment,
        threadData: ThreadData | undefined
    ): CommentIdentity | undefined {
        const fromMap = this.commentIdentities.get(comment);
        if (fromMap
            && (!threadData
                || (fromMap.reviewId === threadData.reviewId
                    && fromMap.threadId === threadData.threadId))) {
            return fromMap;
        }
        const tagged = comment as IdentifiedComment;
        if (tagged.__offlineCommentId
            && tagged.__offlineThreadId
            && tagged.__offlineReviewId
            && (!threadData
                || (tagged.__offlineReviewId === threadData.reviewId
                    && tagged.__offlineThreadId === threadData.threadId))) {
            return {
                reviewId: tagged.__offlineReviewId,
                threadId: tagged.__offlineThreadId,
                commentId: tagged.__offlineCommentId,
            };
        }
        return undefined;
    }

    resolveThread(thread: vscode.CommentThread): void {
        this.setThreadResolution(thread, true);
    }

    unresolveThread(thread: vscode.CommentThread): void {
        this.setThreadResolution(thread, false);
    }

    private setThreadResolution(thread: vscode.CommentThread, resolved: boolean): void {
        const data = (thread as ManagedCommentThread).__threadData;
        if (!data || !this.persistMutation(data.reviewId, onCommit => resolved
            ? this.storageService.resolveThread(data.reviewId, data.threadId, onCommit)
            : this.storageService.unresolveThread(data.reviewId, data.threadId, onCommit), { thread })) {
            throw new Error(STALE_COMMENT);
        }
    }

    addSuggestionReply(thread: vscode.CommentThread, reviewId: string | undefined, text: string): void {
        const data = (thread as ManagedCommentThread).__threadData;
        if (!data || data.reviewId !== reviewId) {
            throw new Error('the comment thread is no longer displayed');
        }
        this.persistReply(data, text);
    }

    addReply(thread: vscode.CommentThread, text: string): void {
        const managed = thread as ManagedCommentThread;
        if (!managed.__threadData) {
            throw new Error(STALE_COMMENT);
        }
        this.persistReply(managed.__threadData, text, thread);
    }

    private persistReply({ reviewId, threadId }: ThreadData, text: string, thread?: vscode.CommentThread): void {
        const comment = this.persistMutation(reviewId, onCommit =>
            this.storageService.addReplyToThread(reviewId, threadId, text, this.authorIdentity.get(), onCommit), { thread });
        if (!comment) throw new Error(STALE_COMMENT);
    }

    private persistMutation<T>(
        reviewId: string, write: (onCommit: OnCommentsCommit) => T,
        { created, thread }: { created?: (value: T) => ReviewThreadProjection; thread?: vscode.CommentThread } = {}
    ): T {
        let commit: (() => void) | undefined;
        const result = write((comments, revision) => {
            commit = () => {
                if (this.storageService.getReviewRevision(reviewId) !== revision) return;
                const plan = this.activePlan;
                if (plan?.reviewId === reviewId && this.anchorResolver) {
                    const state = this.anchorResolver.applyCommittedComments(plan, comments, revision, created?.(result));
                    if (state) this.reconcileProjections(plan, state);
                } else if (thread) {
                    // An older command can still own its saved review by UUID.
                    // Refresh its thread without touching the comparison now shown.
                    const id = (thread as ManagedCommentThread).__threadData?.threadId;
                    const saved = comments.threads.find(candidate => candidate.id === id);
                    thread.comments = saved ? this.toVscodeComments(reviewId, saved) : [];
                    if (saved) this.applyThreadState(thread, saved);
                }
            };
        });
        commit?.();
        return result;
    }

    saveEditedComment(thread: vscode.CommentThread, comment: vscode.Comment, newBody: string): void {
        const managed = thread as ManagedCommentThread;
        const threadData = managed.__threadData;
        const identity = this.resolveCommentIdentity(comment, threadData);
        if (!threadData || !identity) {
            throw new Error('Could not match the edited comment to stored review data');
        }

        if (!this.persistMutation(identity.reviewId, onCommit => this.storageService.editComment(
            identity.reviewId, identity.threadId, identity.commentId, newBody, onCommit
        ), { thread })) {
            throw new Error('Could not save the edited comment');
        }
        // A same-body save may have retained the comment object.
        if (thread.comments.includes(comment)) {
            comment.mode = vscode.CommentMode.Preview;
            thread.comments = [...thread.comments];
        }
    }

    /** Reload thread comments from storage, discarding in-progress edit UI state. */
    discardCommentEdits(thread: vscode.CommentThread): void {
        const managed = thread as ManagedCommentThread;
        const threadData = managed.__threadData;
        if (!threadData) {
            return;
        }
        const refreshed = this.storageService
            .loadCommentsForReview(threadData.reviewId)?.threads
            .find(candidate => candidate.id === threadData.threadId);
        if (refreshed) {
            thread.comments = this.toVscodeComments(threadData.reviewId, refreshed);
            managed.__savedThread = refreshed;
        }
    }

    deleteComment(thread: vscode.CommentThread, comment: vscode.Comment): void {
        const managed = thread as ManagedCommentThread;
        const threadData = managed.__threadData;
        const identity = this.resolveCommentIdentity(comment, threadData);
        if (!threadData || !identity) {
            throw new Error(STALE_COMMENT);
        }

        if (!this.persistMutation(identity.reviewId, onCommit => this.storageService.deleteComment(
            identity.reviewId, identity.threadId, identity.commentId, onCommit
        ), { thread })) {
            throw new Error(STALE_COMMENT);
        }
    }

    findThreadForComment(comment: vscode.Comment): vscode.CommentThread | undefined {
        const withParent = comment as CommentWithParent;
        const parent = withParent.parent ?? withParent.thread;
        if (parent) {
            const managedParent = parent as ManagedCommentThread;
            if (managedParent.__threadData || [...this.threads.values()].includes(managedParent)) {
                return parent;
            }
        }

        const identity = this.resolveCommentIdentity(comment, undefined);
        if (identity) {
            for (const thread of this.threads.values()) {
                if (thread.__threadData?.reviewId === identity.reviewId
                    && thread.__threadData.threadId === identity.threadId) {
                    return thread;
                }
            }
        }

        for (const thread of this.threads.values()) {
            if (thread.comments.includes(comment)) {
                return thread;
            }
        }
        for (const thread of this.threads.values()) {
            if (thread.comments.some(candidate =>
                commentBodyText(candidate) === commentBodyText(comment)
                && candidate.author.name === comment.author.name
            )) {
                return thread;
            }
        }
        return undefined;
    }

    private rememberCollapseStates(): void {
        for (const thread of this.threads.values()) {
            if (thread.__threadData) this.collapseStates.set(thread.__threadData.threadId, thread.collapsibleState);
        }
    }

    private disposeRenderedThreads(): void {
        for (const thread of this.threads.values()) thread.dispose();
        this.threads.clear();
    }

    private clearAllThreads(): void {
        this.disposeRenderedThreads();
        this.collapseStates.clear();
    }

    dispose(): void {
        this.clearAllThreads();
        this.controller.dispose();
    }
}

function threadKey(threadId: string, uri: vscode.Uri): string {
    return `${threadId}::${uri.toString()}`;
}

function uriFilePath(uri: vscode.Uri): string {
    return uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
}

function targetFromPlan(
    plan: DiffPlan,
    filePath: string,
    side: 'original' | 'modified'
): ReviewThreadTarget {
    if (side === 'original') {
        return {
            kind: 'git',
            ref: plan.kind === 'branch' ? plan.mergeBaseCommit : plan.headCommit,
            side,
            filePath,
        };
    }
    return plan.kind === 'branch'
        ? { kind: 'git', ref: plan.targetCommit, filePath }
        : {
            kind: 'worktree',
            reviewId: plan.reviewId,
            headCommit: plan.headCommit,
            planId: plan.planId,
            filePath,
        };
}

function projectionForNewThread(
    plan: DiffPlan,
    thread: ReviewThread,
    uri: vscode.Uri,
    side: 'original' | 'modified'
): ReviewThreadProjection {
    return {
        reviewId: plan.reviewId,
        thread,
        side,
        anchorStatus: 'current',
        effectiveStartLine: thread.startLine,
        effectiveEndLine: thread.endLine,
        matches: [{ startLine: thread.startLine, endLine: thread.endLine }],
        currentPlanUri: uri.toString(),
    };
}

function anchorFromDocument(
    document: vscode.TextDocument,
    startLine: number,
    endLine: number
): string {
    const lines: string[] = [];
    for (let line = startLine; line <= endLine; line++) {
        lines.push(document.lineAt(line).text);
    }
    return lines.join('\n');
}
