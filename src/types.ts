import * as vscode from 'vscode';

export type ReviewMode = 'uncommitted' | 'branch';

/** Metadata shared by every persisted review kind. */
export interface ReviewBase {
    id: string;
    /** Persisted source snapshot; branch reviews refresh it as the deletion fallback. */
    sourceCommit: string;
    /** Persisted target snapshot; branch reviews refresh it as the deletion fallback. */
    targetCommit: string;
    createdAt: string;
    reviewedFiles?: string[];
}

export interface BranchReview extends ReviewBase {
    mode: 'branch';
    baseBranch: string;
    targetBranch: string;
}

export interface UncommittedReview extends ReviewBase {
    mode: 'uncommitted';
    branch: string;
}

export type Review = BranchReview | UncommittedReview;

/**
 * Compatibility shape for APIs which still operate on source/target comparisons.
 * Callers must obtain this explicitly instead of reconstructing a review's mode.
 */
export interface ReviewSourceTarget {
    sourceBranch: string;
    targetBranch: string;
    sourceCommit: string;
    targetCommit: string;
}

export function getReviewSourceTarget(review: Review): ReviewSourceTarget {
    if (review.mode === 'branch') {
        return {
            sourceBranch: review.baseBranch,
            targetBranch: review.targetBranch,
            sourceCommit: review.sourceCommit,
            targetCommit: review.targetCommit,
        };
    }

    return {
        sourceBranch: review.branch,
        targetBranch: review.branch,
        sourceCommit: review.sourceCommit,
        targetCommit: review.targetCommit,
    };
}

/** The single user-facing label format for persisted reviews. */
export function formatReviewLabel(review: Review): string {
    return review.mode === 'uncommitted'
        ? `uncommitted (${review.branch})`
        : `${review.targetBranch} vs ${review.baseBranch}`;
}

export interface FileChange {
    status: FileChangeStatus;
    filePath: string;
    oldFilePath?: string; // for renames
}

export type FileChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/** One linked checkout reported by `git worktree list --porcelain -z`. */
export interface GitWorktreeInfo {
    /** Absolute root path of the linked checkout. */
    readonly root: string;
    /** Immutable commit currently checked out by this worktree. */
    readonly headCommit: string;
    /** Short local branch name, absent for detached worktrees. */
    readonly branch?: string;
    readonly detached: boolean;
    /** Whether this is the checkout containing the opened VS Code workspace. */
    readonly isLocal: boolean;
}

/** A file snapshot loaded from Git object storage. */
export interface GitObjectDiffDocument {
    readonly kind: 'git';
    /** An immutable commit hash, never a moving branch name. */
    readonly ref: string;
}

/** The repository's on-disk working tree for one prepared review snapshot. */
export interface WorktreeDiffDocument {
    readonly kind: 'worktree';
    /** UUID-owned review whose prepared plan created this document. */
    readonly reviewId: string;
    /** Immutable HEAD snapshot against which this worktree was prepared. */
    readonly headCommit: string;
    /** Stable identity unique to this prepared worktree plan. */
    readonly planId: string;
    /** Checkout captured by the plan; never inferred from mutable selection. */
    readonly worktreeRoot: string;
}

export type DiffDocument = GitObjectDiffDocument | WorktreeDiffDocument;

interface DiffPlanBase {
    readonly reviewId: string;
    /** Selected linked checkout captured before any asynchronous preparation. */
    readonly worktreeRoot: string;
    readonly left: GitObjectDiffDocument;
    readonly right: DiffDocument;
}

/** A branch review compares the resolved branch snapshots for this refresh. */
export interface BranchDiffPlan extends DiffPlanBase {
    readonly kind: 'branch';
    readonly baseBranch: string;
    readonly targetBranch: string;
    /** Current resolved base-branch tip, retained separately from the merge base. */
    readonly baseCommit: string;
    readonly mergeBaseCommit: string;
    readonly targetCommit: string;
    readonly right: GitObjectDiffDocument;
}

/** An uncommitted review compares the current HEAD snapshot to WORKTREE. */
export interface WorktreeDiffPlan extends DiffPlanBase {
    readonly kind: 'worktree';
    readonly branch: string;
    readonly headCommit: string;
    readonly planId: string;
    readonly right: WorktreeDiffDocument;
}

/**
 * Fully resolved comparison strategy. Commit refs in a plan are immutable and
 * the UI must use its left/right document decisions without branch inference.
 */
export type DiffPlan = BranchDiffPlan | WorktreeDiffPlan;

/** Async diff data which a coordinator can synchronously apply as one state. */
export interface PreparedDiffState {
    readonly plan: DiffPlan;
    readonly files: readonly FileChange[];
    readonly commits: readonly CommitInfo[];
    readonly reviewedFiles: readonly string[];
}

export interface GitThreadTarget {
    readonly kind: 'git';
    /** Immutable commit on which the thread was authored. */
    readonly ref: string;
    /** Existing v2 targets omit this and are interpreted as modified/right. */
    readonly side?: 'original' | 'modified';
    /** Path as it existed in the immutable snapshot. */
    readonly filePath: string;
}

export interface WorktreeThreadTarget {
    readonly kind: 'worktree';
    readonly reviewId: string;
    readonly headCommit: string;
    /** Plan active when authored; retained for stale-HEAD display compatibility. */
    readonly planId: string;
    readonly filePath: string;
}

export type ReviewThreadTarget = GitThreadTarget | WorktreeThreadTarget;

export interface ReviewThread {
    id: string;
    filePath: string;
    startLine: number;
    endLine: number;
    state: 'resolved' | 'unresolved';
    comments: ReviewComment[];
    /** Exact normalized selected lines; optional for existing v2 files. */
    sourceAnchor?: string;
    /** Snapshot/path identity captured when the thread was first persisted. */
    target: ReviewThreadTarget;
}

export type ReviewAnchorStatus =
    | 'current'
    | 'reanchored'
    | 'legacyCurrent'
    | 'notFound'
    | 'ambiguous'
    | 'unavailable';

export interface ReviewAnchorMatch {
    readonly startLine: number;
    readonly endLine: number;
}

export interface ReviewThreadProjection {
    /** Exact disk bytes used for placement, or the last good hash after a failed read. */
    readonly contentHash?: string;
    readonly reviewId: string;
    readonly thread: ReviewThread;
    readonly side: 'original' | 'modified';
    readonly anchorStatus: ReviewAnchorStatus;
    readonly effectiveStartLine?: number;
    readonly effectiveEndLine?: number;
    readonly matches: readonly ReviewAnchorMatch[];
    readonly currentPlanUri?: string;
    readonly historicalGitUri?: string;
}

export interface PreparedReviewCommentState {
    readonly plan: DiffPlan;
    readonly projections: readonly ReviewThreadProjection[];
}

export interface ReviewComment {
    id: string;
    body: string;
    author: string;
    timestamp: string;
}

export interface CommentsFile {
    version: 2;
    sourceBranch: string;
    targetBranch: string;
    sourceCommit: string;
    targetCommit: string;
    threads: ReviewThread[];
}

export function isThreadCurrentForPlan(
    thread: ReviewThread,
    plan: DiffPlan,
    filePath: string = thread.filePath,
    expectedSide: 'original' | 'modified' = 'modified'
): boolean {
    const target = thread.target;
    if (target.filePath !== filePath) {
        return false;
    }
    if ((target.kind === 'git' ? target.side ?? 'modified' : 'modified') !== expectedSide) {
        return false;
    }
    if (target.kind === 'git') {
        const expectedRef = expectedSide === 'original'
            ? plan.kind === 'branch' ? plan.mergeBaseCommit : plan.headCommit
            : plan.kind === 'branch' ? plan.targetCommit : undefined;
        return expectedRef !== undefined && target.ref === expectedRef;
    }
    return expectedSide === 'modified'
        && plan.kind === 'worktree'
        && target.reviewId === plan.reviewId
        && target.headCommit === plan.headCommit;
}

export interface ReviewRegistryData {
    version: 2;
    reviews: Review[];
    activeReviewId?: string;
    activeMode: ReviewMode;
    preferredBaseBranch?: string;
}

export interface CommentFileDiscovery {
    reviewId: string;
    mode: ReviewMode;
    label: string;
    filePath: string;
    isActive: boolean;
}

export interface GitApi {
    repositories: GitRepository[];
    onDidOpenRepository: (cb: (repo: GitRepository) => void) => vscode.Disposable;
}

export interface GitRepository {
    rootUri: vscode.Uri;
    state: {
        HEAD?: {
            name?: string;
            commit?: string;
        };
        onDidChange: vscode.Event<void>;
    };
    getBranches(query: { remote?: boolean }): Promise<GitBranch[]>;
}

export interface GitBranch {
    name?: string;
    commit?: string;
    type?: number;
}

export interface CommitInfo {
    hash: string;
    shortHash: string;
    message: string;
    author: string;
    date: string;
    relativeDate: string;
}
