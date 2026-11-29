import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewAnchorResolver } from '../comments/reviewAnchorResolver';
import { ReviewCommentController } from '../comments/commentController';
import { ReviewFileDecorationProvider } from '../decorations/fileDecorationProvider';
import { GitFileContentProvider } from '../git/gitFileContentProvider';
import { GitCheckoutChange, GitService } from '../git/gitService';
import { ReviewRegistry } from '../services/reviewRegistry';
import { ReviewTransitionCoordinator } from '../services/reviewTransitionCoordinator';
import { StorageService } from '../storage/storageService';
import {
    DiffPlan,
    formatReviewLabel,
    PreparedDiffState,
    Review,
    ReviewMode,
    WorktreeDiffPlan,
} from '../types';
import { errorMessage } from '../util/guards';
import { BranchSelectorWebviewProvider } from '../views/branchSelectorWebviewProvider';
import { ChangedFilesProvider } from '../views/changedFilesProvider';
import { ReviewCommentsProvider } from '../views/reviewCommentsProvider';
import { ReviewsProvider } from '../views/reviewsProvider';

export interface TransitionOptions {
    ensureCommentsFile?: boolean;
    showError?: boolean;
    /**
     * Record the review as this workspace's active one (default). Background
     * refreshes pass false: they must not overwrite another window's choice.
     */
    persistSelection?: boolean;
}

export interface ReviewModeOptions {
    quiet?: boolean;
}

export type ReviewAttempt = 'applied' | 'superseded' | 'failed' | 'pending';

const STALE_RELOAD_RETRY_MS = 200;
const REFS_CHECK_DEBOUNCE_MS = 500;

export interface ReviewSessionDependencies {
    readonly gitService: GitService;
    readonly reviewRegistry: ReviewRegistry;
    readonly storageService: StorageService;
    readonly transitionCoordinator: ReviewTransitionCoordinator;
    readonly reviewAnchorResolver: ReviewAnchorResolver;
    readonly changedFilesProvider: ChangedFilesProvider;
    readonly commentController: ReviewCommentController;
    readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    readonly reviewsProvider: ReviewsProvider;
    readonly reviewCommentsProvider: ReviewCommentsProvider;
    readonly fileDecorationProvider: ReviewFileDecorationProvider;
    readonly gitFileContentProvider: GitFileContentProvider;
}

/**
 * Owns which review is shown and every switch between reviews.
 *
 * Every review switch or refresh runs through one transition generation.
 * Preparation does not mutate visible state; one synchronous apply publishes
 * only the latest winner. Git, save and selector events land here too, so the
 * "latest request wins" rule is enforced in one place.
 */
export class ReviewSession implements vscode.Disposable {
    private readonly gitService: GitService;
    private readonly reviewRegistry: ReviewRegistry;
    private readonly storageService: StorageService;
    private readonly transitionCoordinator: ReviewTransitionCoordinator;
    private readonly reviewAnchorResolver: ReviewAnchorResolver;
    private readonly changedFilesProvider: ChangedFilesProvider;
    private readonly commentController: ReviewCommentController;
    private readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    private readonly reviewsProvider: ReviewsProvider;
    private readonly reviewCommentsProvider: ReviewCommentsProvider;
    private readonly fileDecorationProvider: ReviewFileDecorationProvider;
    private readonly gitFileContentProvider: GitFileContentProvider;

    private transitionRetryTimer: ReturnType<typeof setTimeout> | undefined;
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;
    private worktreeSelectionGeneration = 0;
    private settledGeneration = 0;
    /**
     * The review-mode open (automatic or clicked) that has not finished yet.
     * A checkout before it applies restarts that mode for the new branch;
     * clearing the UI revokes it.
     */
    private pendingOpen: {
        owner: number;
        mode: ReviewMode;
        quiet: boolean;
        /** The review it is opening, once chosen. */
        reviewId?: string;
        /** Settles when the open ends (never rejects). */
        done?: Promise<unknown>;
    } | undefined;
    private openOwners = 0;
    /** Callers waiting for the final result of a transition that is retrying. */
    private retryWaiters: Array<(applied: boolean) => void> = [];
    private retryGeneration: number | undefined;
    private comparisonReview: Review | undefined;
    /**
     * Reviews whose comments changed on disk and await a reload, each with
     * the comments revision of its latest notice. Revisions only grow, so a
     * reload satisfies exactly the notices up to the revision it read.
     */
    private readonly staleReviews = new Map<string, number>();
    /** The comments revision each review's displayed comments were read at. */
    private readonly appliedCommentsRevisions = new Map<string, number>();
    private staleReloadRunning = false;
    private staleReloadTimer: ReturnType<typeof setTimeout> | undefined;
    private refsCheckTimer: ReturnType<typeof setTimeout> | undefined;
    /** A ref check found the session busy; run it when the request settles. */
    private refsCheckDeferred = false;
    /** The repository opened late while a request was unsettled. */
    private lateRestoreDeferred = false;
    /** A stale reload found the session busy; run it when the request settles. */
    private staleReloadDeferred = false;
    /** A HEAD change arrived while a request was unsettled. */
    private headCheckDeferred = false;
    /** A HEAD refresh could not ask Git; retry on the next repository event. */
    private headCheckAfterRepositoryChange = false;
    private disposed = false;

    constructor(dependencies: ReviewSessionDependencies) {
        this.gitService = dependencies.gitService;
        this.reviewRegistry = dependencies.reviewRegistry;
        this.storageService = dependencies.storageService;
        this.transitionCoordinator = dependencies.transitionCoordinator;
        this.reviewAnchorResolver = dependencies.reviewAnchorResolver;
        this.changedFilesProvider = dependencies.changedFilesProvider;
        this.commentController = dependencies.commentController;
        this.branchSelectorProvider = dependencies.branchSelectorProvider;
        this.reviewsProvider = dependencies.reviewsProvider;
        this.reviewCommentsProvider = dependencies.reviewCommentsProvider;
        this.fileDecorationProvider = dependencies.fileDecorationProvider;
        this.gitFileContentProvider = dependencies.gitFileContentProvider;
    }

    /** The review whose comparison the Changed Files view last applied. */
    getComparisonReview(): Review | undefined {
        return this.comparisonReview;
    }

    dispose(): void {
        this.disposed = true;
        this.staleReloadDeferred = false;
        this.headCheckDeferred = false;
        this.refsCheckDeferred = false;
        this.lateRestoreDeferred = false;
        // Supersede in-flight preparations so none publishes after teardown.
        this.transitionCoordinator.beginTransition();
        this.staleReviews.clear();
        this.appliedCommentsRevisions.clear();
        if (this.staleReloadTimer) {
            clearTimeout(this.staleReloadTimer);
        }
        if (this.refsCheckTimer) {
            clearTimeout(this.refsCheckTimer);
        }
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
        if (this.transitionRetryTimer) {
            clearTimeout(this.transitionRetryTimer);
        }
        this.resolveRetryWaiters(undefined, false);
    }

    /**
     * Restore the persisted active review after Git is ready. On first use
     * there is none, so open the default mode rather than an empty tree. If
     * restoring fails, keep the saved review so Refresh can retry it; a
     * transient Git error must not forget which review was open.
     */
    async restore(): Promise<void> {
        const active = this.reviewRegistry.getActiveReview();
        if (!active) {
            if (this.reviewRegistry.isFirstUse()) {
                const attempt = await this.openDefaultMode();
                if (attempt !== 'failed') {
                    return;
                }
            }
            await this.clearReviewUi();
            return;
        }
        if (active.mode === 'uncommitted') {
            // Local is the default worktree; never auto-checkout a saved branch.
            if (await this.reviewUncommitted({ quiet: true }) === 'failed') {
                await this.clearReviewUi(undefined, false, { keepActiveReview: true });
            }
            return;
        }
        const generation = this.transitionCoordinator.beginTransition();
        const restored = await this.transitionToReview(active, { showError: false }, generation);
        // Superseded means a newer request (perhaps the user's) owns the view.
        if (!restored && this.transitionCoordinator.isCurrent(generation)) {
            await this.clearReviewUi(undefined, false, { keepActiveReview: true });
        }
    }

    async transitionToReview(
        review: Review,
        options: TransitionOptions = {},
        reservedGeneration?: number
    ): Promise<boolean | 'pending'> {
        const generation = reservedGeneration ?? this.transitionCoordinator.beginTransition();
        const result = await this.prepareAndApply(review, options, generation);
        if (result !== 'pending') {
            this.settleTransition(generation);
        }
        return result;
    }

    /**
     * The request that owns `generation` finished (applied or failed). While
     * the current generation is unsettled, a user's request is still
     * preparing, waiting on a retry or on a dialog, and background refreshes
     * must not reserve a newer generation over it.
     */
    settleTransition(generation: number): void {
        if (this.transitionCoordinator.isCurrent(generation)) {
            this.settledGeneration = generation;
            if (this.refsCheckDeferred) {
                this.refsCheckDeferred = false;
                this.handleRepositoryStateChanged();
            }
            if (this.lateRestoreDeferred) {
                this.lateRestoreDeferred = false;
                void this.restoreLate();
            }
            if (this.staleReloadDeferred) {
                this.staleReloadDeferred = false;
                void this.reloadStaleComments();
            }
            if (this.headCheckDeferred) {
                this.headCheckDeferred = false;
                void this.handleHeadChanged();
            }
        }
    }

    /** The final result of a transition that returned 'pending'. */
    private awaitRetry(generation: number): Promise<boolean> {
        if (this.retryGeneration !== generation || !this.transitionRetryTimer) {
            return Promise.resolve(false);
        }
        return new Promise(resolve => this.retryWaiters.push(resolve));
    }

    private resolveRetryWaiters(generation: number | undefined, applied: boolean): void {
        if (generation !== undefined && generation !== this.retryGeneration) {
            return;
        }
        const waiters = this.retryWaiters;
        this.retryWaiters = [];
        this.retryGeneration = undefined;
        for (const resolve of waiters) {
            resolve(applied);
        }
    }

    private isIdle(): boolean {
        return this.settledGeneration === this.transitionCoordinator.currentGeneration;
    }

    private async prepareAndApply(
        review: Review,
        options: TransitionOptions,
        generation: number
    ): Promise<boolean | 'pending'> {
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return false;
        }
        try {
            const guarded = await this.transitionCoordinator.prepareStable({
                generation,
                reviewId: review.id,
                worktreeRoot: review.mode === 'uncommitted'
                    ? this.gitService.getSelectedWorktreeRoot()
                    : undefined,
                prepare: async () => {
                    const [prepared, currentBranch] = await Promise.all([
                        this.changedFilesProvider.prepareRefresh(review),
                        this.gitService.getCurrentBranch(),
                    ]);
                    const preparedComments = await this.reviewAnchorResolver.prepare(
                        prepared.plan,
                        prepared.files
                    );
                    return { prepared, currentBranch, preparedComments };
                },
            });
            if (guarded.status === 'superseded'
                || !this.reviewRegistry.getReviewById(review.id)) {
                return false;
            }
            if (guarded.status === 'retry') {
                if (this.transitionRetryTimer) {
                    clearTimeout(this.transitionRetryTimer);
                }
                if (this.retryGeneration !== undefined && this.retryGeneration !== generation) {
                    this.resolveRetryWaiters(undefined, false); // an older request's retry lost
                }
                this.transitionRetryTimer = setTimeout(() => {
                    this.transitionRetryTimer = undefined;
                    if (!this.transitionCoordinator.isCurrent(generation)) {
                        this.resolveRetryWaiters(generation, false);
                        return;
                    }
                    if (!this.reviewRegistry.getReviewById(review.id)) {
                        // The target was deleted meanwhile: this request is over.
                        this.settleTransition(generation);
                        this.resolveRetryWaiters(generation, false);
                        return;
                    }
                    void this.transitionToReview(review, options, generation).then(result => {
                        if (result !== 'pending') {
                            this.resolveRetryWaiters(generation, result);
                        }
                    });
                }, 100);
                this.retryGeneration = generation;
                return 'pending';
            }
            if (!this.transitionCoordinator.isCurrent(generation)
                || !this.transitionCoordinator.inputsAreCurrent(guarded.snapshot)) {
                return false;
            }

            if (this.disposed) {
                return false;
            }
            const { prepared, currentBranch, preparedComments } = guarded.value;
            if (options.ensureCommentsFile !== false) {
                this.storageService.ensureCommentsFileForReview(review.id);
            }
            if (!this.transitionCoordinator.isCurrent(generation)
                || !this.transitionCoordinator.inputsAreCurrent(guarded.snapshot)) {
                return false;
            }
            if (options.persistSelection === false) {
                // Not recording a selection means no registry write to fail
                // on a deleted review; check that it still exists instead.
                this.reviewRegistry.reloadFromDisk();
            }
            const owned = options.persistSelection === false
                ? this.reviewRegistry.getReviewById(review.id) !== undefined
                : this.reviewRegistry.setActiveReview(review.id);
            if (!owned) {
                return false;
            }
            this.reviewAnchorResolver.applyPreparedState(preparedComments);
            // Progress may have been checked while this was preparing; the
            // registry holds the latest, so apply that rather than a snapshot.
            const latestProgress = this.reviewRegistry.getReviewById(review.id)?.reviewedFiles;
            this.changedFilesProvider.applyPreparedState(latestProgress
                ? Object.freeze({ ...prepared, reviewedFiles: Object.freeze([...latestProgress]) })
                : prepared);
            if (prepared.plan.kind === 'branch') {
                try {
                    this.reviewRegistry.updateBranchReviewFallbackCommits(
                        prepared.plan.reviewId,
                        prepared.plan.baseCommit,
                        prepared.plan.targetCommit
                    );
                } catch {
                    // A cache for deleted branches; failing to save it must
                    // not leave consumers on different plans mid-apply.
                }
            }
            this.comparisonReview = this.reviewRegistry.getReviewById(review.id);
            // The apply passed the comments-revision check, so it includes
            // every external change noticed up to its snapshot.
            this.noteCommentsApplied(review.id, guarded.snapshot.commentsRevision);
            this.commentController.setReviewableFiles(
                prepared.files.map(file => file.filePath),
                prepared.files
                    .filter(file => file.status === 'deleted')
                    .map(file => file.filePath)
            );
            this.commentController.loadAllThreads(prepared.plan, preparedComments);
            this.branchSelectorProvider.setReviewState({
                review,
                currentBranch: currentBranch ?? '',
            });
            this.reviewsProvider.refresh();
            this.reviewCommentsProvider.refresh();
            this.fileDecorationProvider.refresh();
            return true;
        } catch (error: unknown) {
            if (this.transitionCoordinator.isCurrent(generation) && options.showError !== false) {
                vscode.window.showErrorMessage(
                    `Offline Review refresh failed: ${errorMessage(error)}`
                );
            }
            return false;
        }
    }

    async clearReviewUi(
        reservedGeneration?: number,
        preserveComparison = false,
        { keepActiveReview = false }: { keepActiveReview?: boolean } = {}
    ): Promise<void> {
        const generation = reservedGeneration ?? this.transitionCoordinator.beginTransition();
        // The view is being cleared on purpose (Clear All, Delete, ...): no
        // unfinished open may recreate a review after a later checkout.
        this.pendingOpen = undefined;
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return;
        }
        // After Delete or Clear the review is already gone from disk; only
        // forget a pointer this window may still hold (no write, no warning).
        if (!keepActiveReview && !this.reviewRegistry.getActiveReview()) {
            this.reviewRegistry.deactivateLocally();
        } else if (!keepActiveReview) {
            try {
                this.reviewRegistry.deactivateReview();
            } catch (error: unknown) {
                // An unwritable registry must not leave an invisible review
                // active here, nor stop the cleanup below; say it was not saved.
                this.reviewRegistry.deactivateLocally();
                vscode.window.showWarningMessage(
                    `Offline Review: the review was closed here, but this could not be saved: ${errorMessage(error)}`
                );
            }
        }
        this.reviewAnchorResolver.clear();
        if (preserveComparison) {
            this.changedFilesProvider.clearReviewProgress();
        } else {
            this.comparisonReview = undefined;
            this.changedFilesProvider.clear();
        }
        this.commentController.setReviewableFiles([]);
        this.commentController.loadAllThreads();
        this.reviewsProvider.refresh();
        this.reviewCommentsProvider.refresh();
        this.fileDecorationProvider.refresh();
        if (preserveComparison) {
            this.settleTransition(generation);
            return;
        }
        // Only a label for the selector: Git being unavailable must not stop
        // the cleanup (or activation, which awaits it).
        const currentBranch = await this.gitService.getCurrentBranch().catch(() => undefined);
        if (this.transitionCoordinator.isCurrent(generation)) {
            this.branchSelectorProvider.setReviewState({
                currentBranch: currentBranch ?? '',
                compare: currentBranch ?? '',
                mode: this.reviewRegistry.getActiveMode(),
            });
        }
        this.settleTransition(generation);
    }

    private async getOrCreateUncommittedReview(branch: string): Promise<Review> {
        const existing = this.reviewRegistry.findReviewByBranch(branch, 'uncommitted');
        return existing ?? this.reviewRegistry.createUncommittedReview(branch, false);
    }

    private async getOrCreateBranchReview(
        baseBranch: string,
        targetBranch: string
    ): Promise<Review> {
        const existing = this.reviewRegistry.listReviews().find(review =>
            review.mode === 'branch'
            && review.baseBranch === baseBranch
            && review.targetBranch === targetBranch
        );
        return existing
            ?? this.reviewRegistry.createBranchReview(baseBranch, targetBranch, false);
    }

    /**
     * Open (or create) a review for the checked-out branch. `findReview` returns
     * the review, a warning when none can be chosen, or undefined when
     * superseded; `describe` builds the success message.
     */
    private async openReviewForCurrentBranch(
        options: ReviewModeOptions,
        failureLabel: string,
        findReview: (branch: string, generation: number) =>
            Promise<{ review: Review } | { warning: string } | undefined>,
        describe: (review: Review, branch: string, fileCount: number) => string,
        noteTarget: (reviewId: string) => void = () => undefined
    ): Promise<ReviewAttempt> {
        const generation = this.transitionCoordinator.beginTransition();
        let branch: string | undefined;
        try {
            branch = await this.gitService.getCurrentBranch();
        } catch (error: unknown) {
            if (!this.transitionCoordinator.isCurrent(generation)) {
                return 'superseded'; // a newer request owns the view; no cleanup
            }
            // Git is unavailable: this request is over, not pending. Report it
            // as a failure (activation's quiet restore must not reject).
            this.settleTransition(generation);
            if (!options.quiet) {
                vscode.window.showErrorMessage(
                    `Could not open ${failureLabel}: ${errorMessage(error)}`
                );
            }
            return 'failed';
        }
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return 'superseded';
        }
        if (!branch) {
            if (!options.quiet) {
                vscode.window.showWarningMessage(
                    'Offline Review: no current Git branch (detached HEAD?).'
                );
            }
            this.settleTransition(generation);
            return 'failed';
        }
        try {
            const found = await findReview(branch, generation);
            if (!this.transitionCoordinator.isCurrent(generation)) {
                return 'superseded';
            }
            if (!found || 'warning' in found) {
                if (found && !options.quiet) {
                    vscode.window.showWarningMessage(found.warning);
                }
                this.settleTransition(generation);
                return 'failed';
            }
            const { review } = found;
            noteTarget(review.id);
            const applied = await this.transitionToReview(
                review,
                { showError: !options.quiet },
                generation
            );
            if (applied === 'pending') {
                // Wait for the retry's final result, so the open (and its
                // claim on the next checkout) lasts until it really ends.
                if (await this.awaitRetry(generation)) {
                    return 'applied';
                }
                return this.transitionCoordinator.isCurrent(generation) ? 'failed' : 'superseded';
            }
            if (!applied) {
                return this.transitionCoordinator.isCurrent(generation) ? 'failed' : 'superseded';
            }
            if (!options.quiet) {
                const count = this.changedFilesProvider.getAllFilePaths().length;
                vscode.window.showInformationMessage(describe(review, branch, count));
            }
            return 'applied';
        } catch (error: unknown) {
            if (!this.transitionCoordinator.isCurrent(generation)) {
                return 'superseded';
            }
            if (!options.quiet) {
                vscode.window.showErrorMessage(
                    `Could not open ${failureLabel}: ${errorMessage(error)}`
                );
            }
            this.settleTransition(generation);
            return 'failed';
        }
    }

    reviewUncommitted(options: ReviewModeOptions = {}): Promise<ReviewAttempt> {
        return this.trackModeOpen('uncommitted', options, noteTarget => this.openReviewForCurrentBranch(
            options,
            'uncommitted review',
            async branch => ({ review: await this.getOrCreateUncommittedReview(branch) }),
            (_review, branch, count) =>
                `Uncommitted review on ${branch}: ${fileCountLabel(count)}`,
            noteTarget
        ));
    }

    private async resolveBaseBranch(
        compareBranch: string,
        generation?: number,
        { offline = false }: { offline?: boolean } = {}
    ): Promise<string | undefined> {
        const branches = await this.gitService.getBranches(true);
        if (generation !== undefined && !this.transitionCoordinator.isCurrent(generation)) {
            return undefined;
        }
        const selected = this.branchSelectorProvider.getSourceBranch()
            || this.reviewRegistry.getPreferredBaseBranch();
        let base = selected && branches.includes(selected) ? selected : undefined;

        if (!base) {
            base = await this.gitService.getPrimaryBranch(branches, undefined, {
                allowUnavailable: false,
                localFallback: false,
                offline,
            });
        }
        if (!base) {
            const sole = await this.gitService.getSoleLocalBranch(compareBranch);
            // Like a pull request, compare against what the local branch
            // tracks when that ref is available locally (no network needed).
            const upstream = sole ? await this.gitService.getUpstreamBranch(sole) : undefined;
            base = upstream && upstream !== compareBranch && branches.includes(upstream)
                ? upstream
                : sole;
        }
        if (!base) {
            const localBranches = await this.gitService.getBranches(false);
            if (localBranches.length === 1 && localBranches[0] === compareBranch) {
                base = compareBranch;
            }
        }
        if (generation !== undefined && !this.transitionCoordinator.isCurrent(generation)) {
            return undefined;
        }
        if (base) {
            this.reviewRegistry.setPreferredBaseBranch(base);
        }
        return base;
    }

    reviewActiveBranch(options: ReviewModeOptions = {}): Promise<ReviewAttempt> {
        return this.trackModeOpen('branch', options, noteTarget => this.openReviewForCurrentBranch(
            options,
            'branch review',
            async (branch, generation) => {
                // Background (quiet) opens, such as startup, stay local-only.
                const base = await this.resolveBaseBranch(branch, generation, {
                    offline: options.quiet === true,
                });
                if (!this.transitionCoordinator.isCurrent(generation)) {
                    return undefined;
                }
                if (!base) {
                    return {
                        warning: 'Offline Review: no primary/base branch found. '
                            + 'Fetch remote metadata or select a base branch.',
                    };
                }
                return { review: await this.getOrCreateBranchReview(base, branch) };
            },
            (review, branch, count) => {
                const suffix = review.mode === 'branch' && review.baseBranch === branch
                    ? ' (intentional primary-branch self-review)'
                    : '';
                return `Branch review: ${formatReviewLabel(review)} — ${fileCountLabel(count)}${suffix}`;
            },
            noteTarget
        ));
    }

    async activateReviewFromUi(review: Review): Promise<void> {
        const generation = this.transitionCoordinator.beginTransition();
        if (review.mode === 'branch') {
            await this.transitionToReview(review, {}, generation);
            return;
        }

        let currentBranch: string | undefined;
        try {
            currentBranch = await this.gitService.getCurrentBranch();
        } catch (error: unknown) {
            this.settleTransition(generation);
            vscode.window.showErrorMessage(
                `Could not open ${formatReviewLabel(review)}: ${errorMessage(error)}`
            );
            return;
        }
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return;
        }
        if (currentBranch === review.branch) {
            await this.transitionToReview(review, {}, generation);
            return;
        }

        const openCurrent = currentBranch
            ? `Open ${currentBranch} (Recommended)`
            : undefined;
        const switchSaved = `Switch to ${review.branch}`;
        const choices = openCurrent
            ? [openCurrent, switchSaved, 'Cancel']
            : [switchSaved, 'Cancel'];
        const answer = await vscode.window.showWarningMessage(
            `This uncommitted review belongs to "${review.branch}", but `
                + `${currentBranch ? `"${currentBranch}" is checked out` : 'HEAD is detached'}.`,
            { modal: true },
            ...choices
        );
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return;
        }

        if (answer === openCurrent && currentBranch) {
            await this.reviewUncommitted();
        } else if (answer === switchSaved) {
            try {
                await this.gitService.checkoutBranch(review.branch);
                await this.transitionToReview(review);
            } catch (error: unknown) {
                vscode.window.showErrorMessage(
                    `Could not switch to ${review.branch}: ${errorMessage(error)}`
                );
            }
        }
        // Cancelled, or the checkout failed: this request is over.
        this.settleTransition(generation);
    }

    /**
     * The repository opened after startup gave up waiting. Restore only if
     * the user has not meanwhile established a comparison or started a
     * request: an explicit action always wins over the late restore.
     */
    private async trackModeOpen(
        mode: ReviewMode,
        options: ReviewModeOptions,
        open: (noteTarget: (reviewId: string) => void) => Promise<ReviewAttempt>
    ): Promise<ReviewAttempt> {
        const owner = ++this.openOwners;
        this.pendingOpen = { owner, mode, quiet: options.quiet === true };
        const noteTarget = (reviewId: string): void => {
            if (this.pendingOpen?.owner === owner) {
                this.pendingOpen.reviewId = reviewId;
            }
        };
        const result = open(noteTarget);
        if (this.pendingOpen?.owner === owner) {
            this.pendingOpen.done = result.catch(() => undefined);
        }
        try {
            return await result;
        } finally {
            // An older open finishing must not revoke its successor.
            if (this.pendingOpen?.owner === owner) {
                this.pendingOpen = undefined;
            }
        }
    }

    /** A review was deleted: an unfinished open for it must not recreate it. */
    cancelPendingOpenFor(reviewId: string): void {
        if (this.pendingOpen?.reviewId === reviewId) {
            this.pendingOpen = undefined;
        }
    }

    private openDefaultMode(): Promise<ReviewAttempt> {
        return this.reviewRegistry.getActiveMode() === 'uncommitted'
            ? this.reviewUncommitted({ quiet: true })
            : this.reviewActiveBranch({ quiet: true });
    }

    async restoreLate(): Promise<void> {
        if (this.disposed || this.changedFilesProvider.getDiffPlan()) {
            return;
        }
        if (!this.isIdle()) {
            // Decide once the user's request settles (it may be cancelled).
            this.lateRestoreDeferred = true;
            return;
        }
        await this.restore();
    }

    /** Explicit refresh: reload the active review's comments now. */
    reloadCommentsFromDisk(): void {
        const active = this.reviewRegistry.getActiveReview();
        if (active) {
            void this.transitionToReview(active, { ensureCommentsFile: false, showError: false });
        } else {
            this.reviewCommentsProvider.refresh();
        }
    }

    /**
     * A review's comments changed on disk (debounced watcher event). Reload
     * just the comments of the applied plan: no new transition generation
     * and no new plan, so a pending review switch is never superseded and
     * open diffs stay valid. If anything moved during the read, retry
     * shortly. The mark clears once a reload (or any successful apply of that
     * review) publishes, or the review is no longer active.
     */
    markCommentsStale(reviewId: string): void {
        if (this.disposed) {
            return;
        }
        this.staleReviews.set(reviewId, this.storageService.getReviewRevision(reviewId));
        void this.reloadStaleComments();
    }

    private noteCommentsApplied(reviewId: string, revision: number): void {
        this.appliedCommentsRevisions.set(reviewId, revision);
        const stale = this.staleReviews.get(reviewId);
        if (stale !== undefined && stale <= revision) {
            this.staleReviews.delete(reviewId);
        }
    }

    private async reloadStaleComments(): Promise<void> {
        if (this.disposed || this.staleReloadRunning) {
            return;
        }
        const active = this.reviewRegistry.getActiveReview();
        for (const reviewId of [...this.staleReviews.keys()]) {
            // Opening an inactive review later reads its comments afresh.
            if (reviewId !== active?.id) {
                this.staleReviews.delete(reviewId);
            }
        }
        const staleRevision = active ? this.staleReviews.get(active.id) : undefined;
        if (!active || staleRevision === undefined) {
            this.reviewCommentsProvider.refresh();
            return;
        }
        if ((this.appliedCommentsRevisions.get(active.id) ?? -1) >= staleRevision) {
            this.staleReviews.delete(active.id); // already shown, e.g. by Refresh
            return;
        }
        const plan = this.changedFilesProvider.getDiffPlan();
        const prepared = this.changedFilesProvider.getPreparedState();
        if (!plan || !prepared || prepared.plan !== plan || plan.reviewId !== active.id) {
            // Nothing of this review is applied; its next apply reads afresh.
            this.staleReviews.delete(active.id);
            return;
        }
        this.staleReloadRunning = true;
        let reloaded: boolean;
        try {
            const generation = this.transitionCoordinator.currentGeneration;
            if (!this.isIdle()) {
                // Wait for the pending request instead of scanning repeatedly.
                reloaded = false;
            } else if (plan.kind === 'worktree'
                && !await this.worktreeComparisonUnchanged(active, plan, prepared.files)) {
                reloaded = await this.reloadChangedWorktree(active, plan, generation);
            } else {
                reloaded = await this.reloadCommentsInPlace(active, plan, prepared.files);
            }
        } catch {
            // A failed read is not a race, and retrying it would loop. Drop
            // only what it attempted; a newer notice still reloads.
            reloaded = true;
            if (this.staleReviews.get(active.id) === staleRevision) {
                this.staleReviews.delete(active.id);
            }
        } finally {
            this.staleReloadRunning = false;
        }
        if (!reloaded || this.staleReviews.has(active.id)) {
            if (this.isIdle()) {
                this.scheduleStaleReload();
            } else {
                this.staleReloadDeferred = true;
            }
        }
    }

    /**
     * An uncommitted review's file list and checkout can change behind it
     * (another window or tool edits files, a linked checkout moves). A
     * comment reload must not resolve against the old list or checkout.
     */
    private async worktreeComparisonUnchanged(
        active: Review,
        plan: WorktreeDiffPlan,
        files: PreparedDiffState['files'],
        { trustCheckoutOnScanFailure = true }: { trustCheckoutOnScanFailure?: boolean } = {}
    ): Promise<boolean> {
        let fresh: PreparedDiffState;
        try {
            fresh = await this.changedFilesProvider.prepareRefresh(active);
        } catch {
            // The file list cannot be checked right now (say, a locked Git
            // index). A comment reload may still use the known files while
            // the checkout is unchanged; other callers assume a change.
            return trustCheckoutOnScanFailure
                && this.gitService.isCheckoutAt(plan.worktreeRoot, plan.branch, plan.headCommit);
        }
        // JSON keeps paths containing separators distinct; the plain sort
        // compares code units, so distinct Unicode spellings stay distinct.
        const key = (list: PreparedDiffState['files']): string => list
            .map(file => JSON.stringify([file.status, file.oldFilePath ?? null, file.filePath]))
            .sort()
            .join('\n');
        return fresh.plan.kind === 'worktree'
            && fresh.plan.worktreeRoot === plan.worktreeRoot
            && fresh.plan.branch === plan.branch
            && fresh.plan.headCommit === plan.headCommit
            && key(fresh.files) === key(files);
    }

    /**
     * The comparison itself changed, so prepare it afresh, but only when no
     * request is unsettled, and without recording a selection.
     */
    private async reloadChangedWorktree(
        active: Review,
        plan: DiffPlan,
        checkedGeneration: number
    ): Promise<boolean> {
        // The file-list check awaited Git: only rebuild if this review still
        // owns the view exactly as it did when the check started.
        if (!this.isIdle()
            || !this.transitionCoordinator.isCurrent(checkedGeneration)
            || this.changedFilesProvider.getDiffPlan() !== plan
            || this.reviewRegistry.getActiveReview()?.id !== active.id) {
            return false;
        }
        const generation = this.transitionCoordinator.beginTransition();
        const result = await this.transitionToReview(active, {
            ensureCommentsFile: false,
            showError: false,
            persistSelection: false,
        }, generation);
        if (result === false && this.transitionCoordinator.isCurrent(generation)) {
            throw new Error('Reloading the review failed');
        }
        return result !== false;
    }

    /**
     * Re-read only the comments of the applied plan: no new generation, no
     * new plan and no registry write, so nothing is superseded, open diffs
     * stay valid and other windows' selections are untouched. Returns false
     * when something moved during the read.
     */
    private async reloadCommentsInPlace(
        active: Review,
        plan: DiffPlan,
        files: PreparedDiffState['files']
    ): Promise<boolean> {
        const generation = this.transitionCoordinator.currentGeneration;
        const inputs = this.transitionCoordinator.captureInputs(
            active.id,
            plan.kind === 'worktree' ? plan.worktreeRoot : undefined
        );
        const comments = await this.reviewAnchorResolver.prepare(plan, files);
        if (this.disposed
            || !this.transitionCoordinator.isCurrent(generation)
            || !this.transitionCoordinator.inputsAreCurrent(inputs)
            || this.changedFilesProvider.getDiffPlan() !== plan
            || this.reviewRegistry.getActiveReview()?.id !== active.id) {
            return false;
        }
        if (plan.kind === 'worktree') {
            // Show open working-tree documents with the bytes on disk now, which
            // the anchors were just resolved against. (A file changing between
            // the two reads can still mismatch, as with any transition.)
            this.gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot);
        }
        this.reviewAnchorResolver.applyPreparedState(comments);
        this.commentController.loadAllThreads(plan, comments);
        this.noteCommentsApplied(active.id, inputs.commentsRevision);
        this.refreshCommentUi();
        return true;
    }

    private scheduleStaleReload(): void {
        if (this.disposed || this.staleReloadTimer) {
            return;
        }
        this.staleReloadTimer = setTimeout(() => {
            this.staleReloadTimer = undefined;
            void this.reloadStaleComments();
        }, STALE_RELOAD_RETRY_MS);
    }

    /**
     * The user picked a base branch in the selector. In branch mode, compare
     * against it now; the selector would otherwise describe a comparison the
     * Changed Files view is not showing.
     */
    async handleBaseSelected(): Promise<void> {
        if (this.reviewRegistry.getActiveMode() !== 'branch') {
            return;
        }
        const active = this.reviewRegistry.getActiveReview();
        if (active?.mode !== 'branch') {
            // No branch review yet: compare the checkout against the base.
            await this.reviewActiveBranch();
            return;
        }
        // Change one endpoint only: keep the saved review's target even when
        // another branch is checked out.
        const base = this.branchSelectorProvider.getSourceBranch();
        // Reselecting the shown base is a no-op only if no other change is
        // pending; otherwise it must win over that change.
        if (!base || (base === active.baseBranch && this.isIdle())) {
            return;
        }
        const generation = this.transitionCoordinator.beginTransition();
        let failure: unknown;
        try {
            const review = await this.getOrCreateBranchReview(base, active.targetBranch);
            let result = await this.transitionToReview(review, {}, generation);
            if (result === 'pending') {
                result = await this.awaitRetry(generation);
            }
            if (result) {
                return;
            }
        } catch (error: unknown) {
            failure = error;
        }
        // Only the request that still owns the selection may roll it back; a
        // newer selection has already replaced this one.
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return;
        }
        this.settleTransition(generation);
        const shown = this.changedFilesProvider.getDiffPlan();
        if (shown?.kind === 'branch') {
            this.branchSelectorProvider.setSourceBranch(shown.baseBranch);
            try {
                this.reviewRegistry.restorePreferredBaseBranch(base, shown.baseBranch);
            } catch {
                // The selector is restored; the original failure is reported below.
            }
        }
        if (failure !== undefined) {
            vscode.window.showErrorMessage(
                `Could not compare against ${base}: ${errorMessage(failure)}`
            );
        }
    }

    /** Retry the active review when no comparison is applied (after a failed restore). */
    async retryActiveReview(): Promise<boolean> {
        const active = this.reviewRegistry.getActiveReview();
        if (!active || this.changedFilesProvider.getDiffPlan()) {
            return false;
        }
        if (active.mode === 'uncommitted') {
            await this.reviewUncommitted();
        } else {
            await this.transitionToReview(active);
        }
        return true;
    }

    /**
     * Repository state changed (a fetch, commit or ref update among others).
     * A branch review compares refs, so re-run it when either endpoint moved.
     */
    handleRepositoryStateChanged(): void {
        if (this.disposed) {
            return;
        }
        if (this.headCheckAfterRepositoryChange) {
            this.headCheckAfterRepositoryChange = false;
            void this.handleHeadChanged();
        }
        if (this.refsCheckTimer) {
            clearTimeout(this.refsCheckTimer);
        }
        this.refsCheckTimer = setTimeout(() => {
            this.refsCheckTimer = undefined;
            void this.refreshMovedBranchReview();
        }, REFS_CHECK_DEBOUNCE_MS);
    }

    private async refreshMovedBranchReview(): Promise<void> {
        if (this.disposed) {
            return;
        }
        if (!this.isIdle()) {
            // A request is still preparing; check its result once it settles.
            this.refsCheckDeferred = true;
            return;
        }
        const active = this.reviewRegistry.getActiveReview();
        const plan = this.changedFilesProvider.getDiffPlan();
        if (active?.mode !== 'branch' || plan?.kind !== 'branch' || plan.reviewId !== active.id) {
            return;
        }
        const generation = this.transitionCoordinator.currentGeneration;
        // A deleted endpoint keeps its applied commit, like the plan's own
        // fallback, so the surviving endpoint can still be followed.
        const resolve = (ref: string, applied: string): Promise<string> =>
            this.gitService.getCommitHash(ref).catch(() => applied);
        const [baseCommit, targetCommit] = await Promise.all([
            resolve(plan.baseBranch, plan.baseCommit),
            resolve(plan.targetBranch, plan.targetCommit),
        ]);
        if (this.disposed) {
            return;
        }
        if (!this.transitionCoordinator.isCurrent(generation) || !this.isIdle()) {
            // Something started meanwhile: discard this result, not the notice.
            if (this.isIdle()) {
                this.handleRepositoryStateChanged();
            } else {
                this.refsCheckDeferred = true;
            }
            return;
        }
        if (this.changedFilesProvider.getDiffPlan() === plan
            && (baseCommit !== plan.baseCommit || targetCommit !== plan.targetCommit)) {
            // Updates this window's comparison; selection stays as recorded.
            await this.transitionToReview(active, { showError: false, persistSelection: false });
        }
    }

    /** Refresh views that show comment counts after a comment mutation. */
    refreshCommentUi(): void {
        this.reviewCommentsProvider.refresh();
        this.fileDecorationProvider.refresh();
        this.changedFilesProvider.fireChange();
    }

    /** A saved document may change an uncommitted review's working tree. */
    handleDocumentSaved(document: vscode.TextDocument): void {
        const selectedWorktreeRoot = this.gitService.getSelectedWorktreeRoot();
        const relevantSource = document.uri.scheme !== 'file'
            || relativePathInRoot(document.uri.fsPath, selectedWorktreeRoot);
        const active = this.reviewRegistry.getActiveReview();
        if (!relevantSource || active?.mode !== 'uncommitted') {
            return;
        }
        this.transitionCoordinator.markWorktreeChanged(selectedWorktreeRoot);

        const plan = this.changedFilesProvider.getDiffPlan();
        if (plan?.kind === 'worktree'
            && plan.reviewId === active.id
            && plan.worktreeRoot === selectedWorktreeRoot) {
            if (document.uri.scheme === 'file') {
                const filePath = relativePathInRoot(
                    document.uri.fsPath,
                    plan.worktreeRoot
                );
                if (filePath) {
                    this.gitFileContentProvider.refreshWorkingTreeFile(
                        filePath,
                        plan.worktreeRoot
                    );
                }
            } else {
                this.gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot);
            }
        }
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
        const reviewId = active.id;
        this.refreshTimer = setTimeout(() => {
            const current = this.reviewRegistry.getActiveReview();
            if (current?.id === reviewId
                && current.mode === 'uncommitted'
                && this.gitService.getSelectedWorktreeRoot() === selectedWorktreeRoot) {
                // Always reserve a fresh winner. This is also the fallback
                // when a save raced a preparation that later failed.
                void this.reviewUncommitted({ quiet: true });
            }
        }, 500);
    }

    /**
     * The selector changes only the Git review context. VS Code stays in the
     * original workspace while the active mode is reapplied to the new checkout.
     */
    async handleWorktreeSelectionChanged(): Promise<void> {
        const selectionGeneration = ++this.worktreeSelectionGeneration;
        const initiatingReviewId = this.reviewRegistry.getActiveReview()?.id;
        if (!initiatingReviewId) {
            await this.clearReviewUi();
            this.branchSelectorProvider.refresh();
            this.fileDecorationProvider.refresh();
            return;
        }
        const applySelectedMode = (): Promise<ReviewAttempt> =>
            this.reviewRegistry.getActiveMode() === 'uncommitted'
                ? this.reviewUncommitted({ quiet: true })
                : this.reviewActiveBranch({ quiet: true });
        let result = await applySelectedMode();
        if (this.disposed || selectionGeneration !== this.worktreeSelectionGeneration) {
            return;
        }

        // A background refresh (or a chain of them, say several saves) took
        // over; it may well apply the selected checkout. Let them finish
        // before deciding whether to retry.
        while (result === 'superseded' && this.pendingOpen?.quiet && this.pendingOpen.done) {
            await this.pendingOpen.done;
            if (this.disposed || selectionGeneration !== this.worktreeSelectionGeneration) {
                return;
            }
        }
        const appliedPlan = this.changedFilesProvider.getDiffPlan();
        if (result === 'superseded'
            // A newer explicit (clicked) open won: do not retry over it.
            && !(this.pendingOpen && !this.pendingOpen.quiet)
            && appliedPlan?.worktreeRoot !== this.gitService.getSelectedWorktreeRoot()) {
            // A background event raced the selector. Retry once so the
            // latest selected checkout remains authoritative, unless a
            // destructive command deliberately made the UI inactive.
            if (this.reviewRegistry.getActiveReview()?.id !== initiatingReviewId) {
                return;
            }
            result = await applySelectedMode();
            if (this.disposed || selectionGeneration !== this.worktreeSelectionGeneration) {
                return;
            }
        }
        if (result === 'failed') {
            await this.clearReviewUi();
        }
        this.branchSelectorProvider.refresh();
        this.fileDecorationProvider.refresh();
    }

    handleCheckoutChanged({ branch }: GitCheckoutChange): void {
        if (!this.gitService.isLocalWorktreeSelected()) {
            return;
        }
        // Open worktree documents may survive checkouts; invalidate each
        // actual cached identity before preparing the next branch state.
        this.gitFileContentProvider.refreshAllWorkingTree(
            this.gitService.getSelectedWorktreeRoot()
        );
        if (!this.reviewRegistry.getActiveReview()) {
            if (this.pendingOpen && branch) {
                // An unfinished open was for the previous branch: open the new one.
                const { mode, quiet } = this.pendingOpen;
                void (mode === 'uncommitted'
                    ? this.reviewUncommitted({ quiet })
                    : this.reviewActiveBranch({ quiet }));
                return;
            }
            void this.clearReviewUi();
            return;
        }
        if (!branch) {
            // Reserve immediately so any in-flight transition for the former
            // branch cannot publish after the checkout becomes detached.
            const generation = this.transitionCoordinator.beginTransition();
            if (this.reviewRegistry.getActiveMode() === 'uncommitted') {
                void this.clearReviewUi(generation);
                void vscode.window.showWarningMessage(
                    'Offline Review: uncommitted reviews are unavailable while HEAD is detached. '
                        + 'Check out a branch to continue.'
                );
            } else {
                this.settleTransition(generation);
            }
            return;
        }

        if (this.reviewRegistry.getActiveMode() === 'uncommitted') {
            // This path reserves its generation before the first Git await,
            // so rapid B -> C checkouts cannot let B cancel C.
            void this.reviewUncommitted({ quiet: true });
        } else {
            void this.reviewActiveBranch({ quiet: true });
        }
    }

    /**
     * Whether the applied plan already reflects the checkout: for an
     * uncommitted review the same HEAD is not enough (a reset away and back
     * discards edits), so the changed files are rescanned too.
     */
    private async planShowsCurrentHead(active: Review, plan: DiffPlan | undefined): Promise<boolean> {
        try {
            if (plan?.kind === 'worktree') {
                // Cheap check first: a moved HEAD needs a rebuild anyway, and
                // the rebuild scans the files once.
                if (!await this.gitService.isCheckoutAt(plan.worktreeRoot, plan.branch, plan.headCommit)) {
                    return false;
                }
                if (this.disposed) {
                    return true; // start no new scan after teardown
                }
                const prepared = this.changedFilesProvider.getPreparedState();
                return prepared?.plan === plan
                    && await this.worktreeComparisonUnchanged(active, plan, prepared.files, {
                        trustCheckoutOnScanFailure: false,
                    });
            }
            if (plan?.kind === 'branch') {
                return await this.gitService.getCommitHash(plan.targetBranch) === plan.targetCommit;
            }
        } catch {
            // Unknown: refresh to be safe.
        }
        return false;
    }

    async handleHeadChanged(): Promise<void> {
        if (!this.gitService.isLocalWorktreeSelected()) {
            return;
        }
        if (this.disposed) {
            return;
        }
        if (!this.isIdle()) {
            // A request is preparing (or waiting on a dialog): decide once it settles.
            this.headCheckDeferred = true;
            return;
        }
        const active = this.reviewRegistry.getActiveReview();
        if (!active) {
            return;
        }
        const generation = this.transitionCoordinator.currentGeneration;
        const plan = this.changedFilesProvider.getDiffPlan();
        let detached: boolean;
        try {
            detached = active.mode === 'uncommitted'
                && !await this.gitService.getCurrentBranch();
        } catch {
            // Git is unavailable; asking again now would fail the same way.
            this.headCheckAfterRepositoryChange = true;
            return;
        }
        if (this.disposed) {
            return;
        }
        // Another review won meanwhile: this notice no longer applies.
        if (this.reviewRegistry.getActiveReview()?.id !== active.id
            || this.changedFilesProvider.getDiffPlan() !== plan) {
            return;
        }
        // Same review, but a request started (and maybe was cancelled) while
        // Git answered: discard this lookup, keep the notice.
        if (!this.transitionCoordinator.isCurrent(generation) || !this.isIdle()) {
            if (this.isIdle()) {
                void this.handleHeadChanged();
            } else {
                this.headCheckDeferred = true;
            }
            return;
        }
        if (detached) {
            await this.clearReviewUi();
            return;
        }
        if (await this.planShowsCurrentHead(active, plan)) {
            return; // e.g. the transition this notice waited for already applied it
        }
        // That check awaited Git too: re-verify ownership before rebuilding.
        if (this.disposed
            || !this.transitionCoordinator.isCurrent(generation)
            || !this.isIdle()
            || this.reviewRegistry.getActiveReview()?.id !== active.id
            || this.changedFilesProvider.getDiffPlan() !== plan) {
            if (!this.disposed
                && this.reviewRegistry.getActiveReview()?.id === active.id
                && this.changedFilesProvider.getDiffPlan() === plan) {
                this.headCheckDeferred = true; // same review: keep the notice
                if (this.isIdle()) {
                    this.headCheckDeferred = false;
                    void this.handleHeadChanged();
                }
            }
            return;
        }
        // Same review, new commit: refresh without re-recording the selection.
        await this.transitionToReview(active, { persistSelection: false });
    }
}

function fileCountLabel(count: number): string {
    return `${count} file${count === 1 ? '' : 's'}`;
}

function relativePathInRoot(filePath: string, root: string): string | undefined {
    const relative = path.relative(root, filePath);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)) {
        return undefined;
    }
    return relative.split(path.sep).join('/');
}
