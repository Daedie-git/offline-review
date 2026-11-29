import * as vscode from 'vscode';
import { getDiffDocumentUri, GitFileContentResult, GitService, parseDiffDocumentUri } from '../git/gitService';
import { resolveExactLines, resolveExactLineSequence, splitExactLines } from '../lineSequenceResolver';
import { StorageService } from '../storage/storageService';
import {
    CommentsFile,
    DiffDocument,
    DiffPlan,
    FileChange,
    PreparedReviewCommentState,
    ReviewThread,
    ReviewThreadProjection,
} from '../types';

interface Candidate {
    readonly side: 'original' | 'modified';
    readonly document: DiffDocument;
    readonly uri: string;
}

interface WorktreeAnchor {
    readonly base: ReviewThreadProjection;
    readonly sourceAnchor?: string;
}

interface DocumentStamp {
    readonly revision: number;
    readonly version?: number;
}

interface TrackedDocument {
    revision: number;
    reads: number;
}

interface WorktreeRead {
    readonly stamp?: DocumentStamp;
    readonly lines?: readonly string[];
}

interface ProjectedWorktreeAnchor {
    readonly anchor: WorktreeAnchor;
    readonly stamp?: DocumentStamp;
    readonly diskRead?: symbol;
}

export class ReviewAnchorResolver {
    private appliedState: PreparedReviewCommentState | undefined;
    private appliedFiles: readonly FileChange[] = [];
    private readonly preparations = new WeakMap<PreparedReviewCommentState, {
        files: readonly FileChange[];
        release: () => void;
    }>();
    private readonly worktreeAnchors = new WeakMap<ReviewThreadProjection, ProjectedWorktreeAnchor>();
    private documentRevision = 0;
    private readonly documentRevisions = new Map<string, TrackedDocument>();
    private activeDocumentUris = new Set<string>();
    private readonly closedDocuments = new WeakSet<vscode.TextDocument>();
    private readonly projectionChanged = new vscode.EventEmitter<void>();
    readonly onDidChangeProjection = this.projectionChanged.event;

    constructor(
        private readonly gitService: GitService,
        private readonly storageService: StorageService
    ) {}

    async prepare(
        plan: DiffPlan,
        files: readonly FileChange[],
        threads: readonly ReviewThread[] = this.storageService.loadCommentsForReview(plan.reviewId)?.threads ?? [],
        signal?: AbortSignal
    ): Promise<PreparedReviewCommentState> {
        signal?.throwIfAborted();
        const candidates = new Map<string, Candidate>();
        for (const file of files) {
            const side = file.status === 'deleted' ? 'original' : 'modified';
            const document = side === 'original' ? plan.left : plan.right;
            candidates.set(candidateKey(file.filePath, side), {
                side,
                document,
                uri: getDiffDocumentUri(
                    document,
                    file.filePath,
                    side,
                    plan.reviewId,
                    plan.worktreeRoot
                ).toString(),
            });
        }

        const reads = new Map<string, Promise<GitFileContentResult>>();
        const read = (document: DiffDocument, filePath: string): Promise<GitFileContentResult> => {
            const key = document.kind === 'git'
                ? `git:${document.ref}:${filePath}`
                : `worktree:${document.reviewId}:${document.headCommit}:${document.planId}:${document.worktreeRoot}:${filePath}`;
            let pending = reads.get(key);
            if (!pending) {
                pending = this.gitService.getFileContentResult(document, filePath);
                reads.set(key, pending);
            }
            return pending;
        };

        const openUris = new Set(this.openDocuments().keys());
        const worktreeReads = new Map<string, Promise<WorktreeRead>>();
        const releases: Array<() => void> = [];
        let abandoned = false;
        const release = () => {
            abandoned = true;
            for (const done of releases.splice(0)) done();
        };
        const worktreeRead = (candidate: Candidate, filePath: string) => {
            let pending = worktreeReads.get(candidate.uri);
            if (!pending) {
                // Open documents supply their current text synchronously at publication.
                if (abandoned || openUris.has(candidate.uri)) {
                    pending = Promise.resolve({});
                } else {
                    releases.push(this.retainDocumentRead(candidate.uri));
                    const stamp = this.documentStamp(candidate.uri);
                    pending = Promise.resolve().then(() => read(candidate.document, filePath)).then(result => ({
                        stamp, lines: result.status === 'available' ? splitExactLines(result.content) : undefined,
                    }));
                }
                worktreeReads.set(candidate.uri, pending);
            }
            return pending;
        };
        signal?.addEventListener('abort', release, { once: true });
        try {
            const projections = await Promise.all(threads.map(thread =>
                this.resolveThread(plan, thread, candidates, read, worktreeRead)
            ));
            signal?.throwIfAborted();
            const state = freezeState(plan, projections);
            this.preparations.set(state, { files, release });
            return state;
        } catch (error) {
            release();
            throw error;
        } finally {
            signal?.removeEventListener('abort', release);
        }
    }

    discardPreparedState(state: PreparedReviewCommentState): void {
        this.preparations.get(state)?.release();
        this.preparations.delete(state);
    }

    applyPreparedState(state: PreparedReviewCommentState): PreparedReviewCommentState {
        this.appliedFiles = this.preparations.get(state)?.files ?? [];
        try {
            return this.publish(state);
        } finally {
            this.discardPreparedState(state);
        }
    }

    /** Replace only these files' projections, keeping the current plan and other documents. */
    applyFileProjections(state: PreparedReviewCommentState, files: readonly FileChange[]): void {
        const current = this.appliedState;
        if (current?.plan !== state.plan) return;
        const paths = new Set(files.map(file => file.filePath));
        this.publish(freezeState(state.plan, [
            ...current.projections.filter(projection => !paths.has(projection.thread.filePath)),
            ...state.projections,
        ]));
    }

    getAppliedState(plan?: DiffPlan): PreparedReviewCommentState | undefined {
        if (!this.appliedState) {
            return undefined;
        }
        if (plan && !samePlan(this.appliedState.plan, plan)) {
            return undefined;
        }
        return this.appliedState;
    }

    /** Reconcile only the exact virtual target. A closed document no longer owns its projection. */
    reconcileDocument(document: vscode.TextDocument, closed = false): void {
        if (parseDiffDocumentUri(document.uri)?.document.kind !== 'worktree') return;
        const uri = document.uri.toString();
        if (closed) this.closedDocuments.add(document);
        else this.closedDocuments.delete(document); // A language change can reopen the same object.
        const revision = ++this.documentRevision;
        const tracked = this.documentRevisions.get(uri);
        if (tracked) tracked.revision = revision;
        const state = this.appliedState;
        if (state && this.activeDocumentUris.has(uri)) {
            this.publish(state, { uri, document: closed ? this.openDocuments().get(uri) : document });
            this.projectionChanged.fire();
        }
    }

    /** Update every thread from the exact snapshot written under the review lock. */
    applyCommittedComments(
        plan: DiffPlan, comments: CommentsFile, revision: number, created?: ReviewThreadProjection
    ): PreparedReviewCommentState | undefined {
        const state = this.getAppliedState(plan);
        if (!state || this.storageService.getReviewRevision(plan.reviewId) !== revision) return undefined;
        const known = new Map(state.projections.map(projection => [projection.thread.id, projection]));
        if (created) {
            let projection = created;
            if (created.thread.target.kind === 'worktree' && created.currentPlanUri) {
                const anchor = { base: unavailableProjection(created), sourceAnchor: created.thread.sourceAnchor };
                // A composer can outlive its document. Let publication use the live text
                // or, if closed, leave the placement unavailable until disk resolves it.
                projection = this.projectWorktree(anchor);
            }
            known.set(created.thread.id, projection);
        }
        const projections: ReviewThreadProjection[] = [];
        const missing: ReviewThread[] = [];
        for (const thread of comments.threads) {
            const old = known.get(thread.id);
            if (old && sameAuthoredAnchor(old.thread, thread)) {
                const projection = { ...old, thread };
                const source = this.worktreeAnchors.get(old);
                if (source) this.worktreeAnchors.set(projection, {
                    ...source, anchor: { ...source.anchor, base: { ...source.anchor.base, thread } },
                });
                projections.push(projection);
            } else {
                missing.push(thread);
            }
        }
        const applied = this.publish(freezeState(state.plan, projections));
        if (missing.length) {
            void this.prepare(state.plan, this.appliedFiles, missing).then(prepared => {
                try {
                    const current = this.appliedState;
                    if (current?.plan !== state.plan || this.storageService.getReviewRevision(plan.reviewId) !== revision) return;
                    const added = new Set(current.projections.map(projection => projection.thread.id));
                    this.publish(freezeState(state.plan, [...current.projections,
                        ...prepared.projections.filter(projection => !added.has(projection.thread.id))]));
                    this.projectionChanged.fire();
                } finally {
                    this.discardPreparedState(prepared);
                }
            }).catch(() => { /* A subsequent refresh can retry the missing projections. */ });
        }
        return applied;
    }

    clear(): void {
        this.appliedState = undefined;
        this.appliedFiles = [];
        this.trackActiveDocuments(new Set());
    }

    dispose(): void {
        this.clear();
        this.documentRevisions.clear();
        this.projectionChanged.dispose();
    }

    private openDocuments(): Map<string, vscode.TextDocument> {
        return new Map(vscode.workspace.textDocuments.filter(document =>
            document.uri.scheme === 'git-local-review' && !this.closedDocuments.has(document)
        ).map(document => [document.uri.toString(), document]));
    }

    private documentStamp(uri: string, document?: vscode.TextDocument): DocumentStamp {
        return { revision: this.documentRevisions.get(uri)?.revision ?? this.documentRevision, version: document?.version };
    }

    private trackDocument(uri: string): TrackedDocument {
        let tracked = this.documentRevisions.get(uri);
        if (!tracked) {
            tracked = { revision: this.documentRevision, reads: 0 };
            this.documentRevisions.set(uri, tracked);
        }
        return tracked;
    }

    private retainDocumentRead(uri: string): () => void {
        const tracked = this.trackDocument(uri);
        tracked.reads++;
        return () => {
            if (--tracked.reads === 0 && !this.activeDocumentUris.has(uri)) this.documentRevisions.delete(uri);
        };
    }

    private trackActiveDocuments(next: Set<string>): void {
        for (const uri of this.activeDocumentUris) {
            if (!next.has(uri) && this.documentRevisions.get(uri)?.reads === 0) this.documentRevisions.delete(uri);
        }
        this.activeDocumentUris = next;
        for (const uri of next) this.trackDocument(uri);
    }

    private projectWorktree(
        anchor: WorktreeAnchor, stamp?: DocumentStamp, lines?: readonly string[], diskRead?: symbol
    ): ReviewThreadProjection {
        const { base, sourceAnchor } = anchor;
        const { startLine, endLine } = base.thread;
        let projection = { ...base };
        if (lines) {
            if (sourceAnchor !== undefined) {
                projection = applyResolution(base, resolveExactLines(lines, sourceAnchor, startLine, endLine));
            } else if (rangeExistsInLines(lines, startLine, endLine)) {
                projection = { ...base, anchorStatus: 'legacyCurrent', effectiveStartLine: startLine, effectiveEndLine: endLine };
            }
        }
        this.worktreeAnchors.set(projection, { anchor, stamp, diskRead });
        return projection;
    }

    /** Publication is synchronous for open documents; stale disk results never get displayed. */
    private publish(
        state: PreparedReviewCommentState, observed?: { uri: string; document?: vscode.TextDocument }
    ): PreparedReviewCommentState {
        let documents: Map<string, vscode.TextDocument> | undefined;
        if (!observed) {
            this.trackActiveDocuments(new Set(state.projections.flatMap(projection =>
                projection.currentPlanUri && this.worktreeAnchors.has(projection) ? [projection.currentPlanUri] : [])));
            if (this.activeDocumentUris.size) documents = this.openDocuments();
        }
        const inputs = new Map<string, { stamp: DocumentStamp; document?: vscode.TextDocument; lines?: readonly string[] }>();
        const stale = new Map<string, { filePath: string; stamp: DocumentStamp; owner: symbol }>();
        const projections = state.projections.map(projection => {
            const source = this.worktreeAnchors.get(projection);
            const uri = projection.currentPlanUri;
            if (!source || !uri || (observed && uri !== observed.uri)) return projection;
            let input = inputs.get(uri);
            if (!input) {
                const document = observed ? observed.document : documents?.get(uri);
                input = { document, stamp: this.documentStamp(uri, document) };
                inputs.set(uri, input);
            }
            if (sameStamp(source.stamp, input.stamp)) return projection;
            if (input.document) input.lines ??= splitExactLines(input.document.getText());
            if (!input.document && !stale.has(uri)) {
                stale.set(uri, { filePath: projection.thread.filePath, stamp: input.stamp, owner: Symbol() });
            }
            return this.projectWorktree(source.anchor, input.stamp, input.lines, stale.get(uri)?.owner);
        });
        const applied = projections.some((projection, index) => projection !== state.projections[index])
            ? freezeState(state.plan, projections) : state;
        this.appliedState = applied;
        if (applied.plan.kind === 'worktree') {
            // Once a newer read starts it owns all waiting anchors for this URI.
            for (const projection of applied.projections) {
                const source = this.worktreeAnchors.get(projection);
                const read = projection.currentPlanUri && stale.get(projection.currentPlanUri);
                if (source?.diskRead && read && source.diskRead !== read.owner) {
                    this.worktreeAnchors.set(projection, { ...source, stamp: read.stamp, diskRead: read.owner });
                }
            }
            for (const [uri, { filePath, stamp, owner }] of stale) {
                void this.refreshClosedDocument(applied.plan, uri, filePath, stamp, owner);
            }
        }
        return applied;
    }

    private async refreshClosedDocument(
        plan: Extract<DiffPlan, { kind: 'worktree' }>, uri: string, filePath: string, stamp: DocumentStamp, owner: symbol
    ): Promise<void> {
        const release = this.retainDocumentRead(uri);
        try {
            const result = await this.gitService.getFileContentResult(plan.right, filePath);
            const current = this.appliedState;
            if (current?.plan !== plan || !sameStamp(stamp, this.documentStamp(uri))) return;
            const lines = result.status === 'available' ? splitExactLines(result.content) : undefined;
            let changed = false;
            const projections = current.projections.map(projection => {
                const source = this.worktreeAnchors.get(projection);
                if (source?.diskRead !== owner) return projection;
                changed = true;
                return this.projectWorktree(source.anchor, stamp, lines);
            });
            if (changed) {
                this.appliedState = freezeState(plan, projections);
                this.projectionChanged.fire();
            }
        } catch {
            // Leave the anchor unavailable if this disk read fails.
        } finally {
            release();
        }
    }

    private async resolveThread(
        plan: DiffPlan,
        thread: ReviewThread,
        candidates: ReadonlyMap<string, Candidate>,
        read: (document: DiffDocument, filePath: string) => Promise<GitFileContentResult>,
        readWorktree: (candidate: Candidate, filePath: string) => Promise<WorktreeRead>
    ): Promise<ReviewThreadProjection> {
        const side = threadSide(thread);
        const historicalGitUri = thread.target.kind === 'git'
            ? getDiffDocumentUri(
                { kind: 'git', ref: thread.target.ref },
                thread.target.filePath,
                side,
                plan.reviewId,
                plan.worktreeRoot
            ).toString()
            : undefined;
        const base = {
            reviewId: plan.reviewId,
            thread,
            side,
            matches: [] as const,
            historicalGitUri,
        };
        if (thread.filePath !== thread.target.filePath
            || (thread.target.kind === 'worktree' && thread.target.reviewId !== plan.reviewId)) {
            return { ...base, anchorStatus: 'unavailable' };
        }
        const candidate = candidates.get(candidateKey(thread.target.filePath, side));
        if (!candidate) {
            return { ...base, anchorStatus: 'unavailable' };
        }

        if (thread.sourceAnchor === undefined && thread.target.kind === 'worktree') {
            if (plan.kind !== 'worktree' || thread.target.headCommit !== plan.headCommit) {
                return { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri };
            }
            const { stamp, lines } = await readWorktree(candidate, thread.filePath);
            return this.projectWorktree({ base: { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri } }, stamp, lines);
        }

        let sourceAnchor = thread.sourceAnchor;
        if (sourceAnchor === undefined) {
            const target = thread.target;
            if (target.kind !== 'git') {
                return { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri };
            }
            const historical = await read(
                { kind: 'git', ref: target.ref },
                target.filePath
            );
            if (historical.status === 'unavailable') {
                return { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri };
            }
            sourceAnchor = anchorAtRange(
                historical.content,
                thread.startLine,
                thread.endLine
            );
            if (sourceAnchor === undefined) {
                return { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri };
            }
        }

        const target: ReviewThreadProjection = { ...base, anchorStatus: 'unavailable', currentPlanUri: candidate.uri };
        if (candidate.document.kind === 'worktree') {
            const { stamp, lines } = await readWorktree(candidate, thread.filePath);
            return this.projectWorktree({ base: target, sourceAnchor }, stamp, lines);
        }
        const current = await read(candidate.document, thread.target.filePath);
        return current.status === 'unavailable' ? target : applyResolution(target,
            resolveExactLineSequence(current.content, sourceAnchor, thread.startLine, thread.endLine));
    }
}

function freezeState(plan: DiffPlan, projections: ReviewThreadProjection[]): PreparedReviewCommentState {
    return Object.freeze({ plan, projections: Object.freeze(projections) });
}

function sameAuthoredAnchor(a: ReviewThread, b: ReviewThread): boolean {
    // Writers merge by UUID, but the file can also be edited outside the extension.
    return a.filePath === b.filePath && a.startLine === b.startLine && a.endLine === b.endLine
        && a.sourceAnchor === b.sourceAnchor && JSON.stringify(a.target) === JSON.stringify(b.target);
}

function sameStamp(a: DocumentStamp | undefined, b: DocumentStamp): boolean {
    return a?.revision === b.revision && a.version === b.version;
}

function unavailableProjection(projection: ReviewThreadProjection): ReviewThreadProjection {
    return { ...projection, anchorStatus: 'unavailable', matches: [], effectiveStartLine: undefined, effectiveEndLine: undefined };
}

function applyResolution(
    projection: ReviewThreadProjection, resolution: ReturnType<typeof resolveExactLines>
): ReviewThreadProjection {
    return { ...projection, anchorStatus: resolution.status, matches: resolution.matches,
        effectiveStartLine: resolution.effectiveStartLine, effectiveEndLine: resolution.effectiveEndLine };
}

export function isEffectiveReviewProjection(
    projection: ReviewThreadProjection
): boolean {
    return projection.anchorStatus === 'current'
        || projection.anchorStatus === 'reanchored'
        || projection.anchorStatus === 'legacyCurrent';
}

export function normalizeReviewFilePath(filePath: string): string | undefined {
    if (!filePath || filePath.includes('\0') || filePath.includes('\\')
        || filePath.startsWith('/') || filePath.endsWith('/')) {
        return undefined;
    }
    const parts = filePath.split('/');
    return parts.some(part => !part || part === '.' || part === '..')
        ? undefined
        : parts.join('/');
}

function candidateKey(filePath: string, side: 'original' | 'modified'): string {
    return `${side}\0${filePath}`;
}

function threadSide(thread: ReviewThread): 'original' | 'modified' {
    return thread.target.kind === 'git' ? thread.target.side ?? 'modified' : 'modified';
}

function anchorAtRange(
    content: string,
    startLine: number,
    endLine: number
): string | undefined {
    const lines = splitExactLines(content);
    if (!rangeExistsInLines(lines, startLine, endLine)) {
        return undefined;
    }
    return lines.slice(startLine, endLine + 1).join('\n');
}

function rangeExistsInLines(
    lines: readonly string[],
    startLine: number,
    endLine: number
): boolean {
    return Number.isInteger(startLine)
        && Number.isInteger(endLine)
        && startLine >= 0
        && endLine >= startLine
        && endLine < lines.length;
}

function samePlan(left: DiffPlan, right: DiffPlan): boolean {
    return left.reviewId === right.reviewId
        && left.kind === right.kind
        && left.worktreeRoot === right.worktreeRoot
        && (left.kind === 'branch' && right.kind === 'branch'
            ? left.mergeBaseCommit === right.mergeBaseCommit
                && left.targetCommit === right.targetCommit
            : left.kind === 'worktree' && right.kind === 'worktree'
                && left.headCommit === right.headCommit
                && left.planId === right.planId
            );
}
