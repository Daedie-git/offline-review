import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewAnchorResolver } from '../comments/reviewAnchorResolver';
import { ReviewCommentController } from '../comments/commentController';
import { ReviewFileDecorationProvider } from '../decorations/fileDecorationProvider';
import { GitFileContentProvider } from '../git/gitFileContentProvider';
import { GitCheckoutChange, GitService } from '../git/gitService';
import { LocalPrManager } from '../services/localPrManager';
import { ReviewTransitionCoordinator } from '../services/reviewTransitionCoordinator';
import { StorageService } from '../storage/storageService';
import { formatReviewLabel, LocalPr } from '../types';
import { errorMessage } from '../util/guards';
import { BranchSelectorWebviewProvider } from '../views/branchSelectorWebviewProvider';
import { ChangedFilesProvider } from '../views/changedFilesProvider';
import { LocalCommentsProvider } from '../views/localCommentsProvider';
import { LocalPrsProvider } from '../views/localPrsProvider';

export interface TransitionOptions {
    ensureCommentsFile?: boolean;
    showError?: boolean;
}

export interface ReviewModeOptions {
    quiet?: boolean;
}

export type ReviewAttempt = 'applied' | 'superseded' | 'failed' | 'pending';

export interface ReviewSessionDependencies {
    readonly gitService: GitService;
    readonly localPrManager: LocalPrManager;
    readonly storageService: StorageService;
    readonly transitionCoordinator: ReviewTransitionCoordinator;
    readonly reviewAnchorResolver: ReviewAnchorResolver;
    readonly changedFilesProvider: ChangedFilesProvider;
    readonly commentController: ReviewCommentController;
    readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    readonly localPrsProvider: LocalPrsProvider;
    readonly localCommentsProvider: LocalCommentsProvider;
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
    private readonly localPrManager: LocalPrManager;
    private readonly storageService: StorageService;
    private readonly transitionCoordinator: ReviewTransitionCoordinator;
    private readonly reviewAnchorResolver: ReviewAnchorResolver;
    private readonly changedFilesProvider: ChangedFilesProvider;
    private readonly commentController: ReviewCommentController;
    private readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    private readonly localPrsProvider: LocalPrsProvider;
    private readonly localCommentsProvider: LocalCommentsProvider;
    private readonly fileDecorationProvider: ReviewFileDecorationProvider;
    private readonly gitFileContentProvider: GitFileContentProvider;

    private transitionRetryTimer: ReturnType<typeof setTimeout> | undefined;
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;
    private worktreeSelectionGeneration = 0;
    private comparisonReview: LocalPr | undefined;
    /** Reviews whose comments changed on disk and await a reload. */
    private readonly staleReviews = new Set<string>();
    /** Review operations in flight; background reloads wait for none. */
    private activeOperations = 0;

    constructor(dependencies: ReviewSessionDependencies) {
        this.gitService = dependencies.gitService;
        this.localPrManager = dependencies.localPrManager;
        this.storageService = dependencies.storageService;
        this.transitionCoordinator = dependencies.transitionCoordinator;
        this.reviewAnchorResolver = dependencies.reviewAnchorResolver;
        this.changedFilesProvider = dependencies.changedFilesProvider;
        this.commentController = dependencies.commentController;
        this.branchSelectorProvider = dependencies.branchSelectorProvider;
        this.localPrsProvider = dependencies.localPrsProvider;
        this.localCommentsProvider = dependencies.localCommentsProvider;
        this.fileDecorationProvider = dependencies.fileDecorationProvider;
        this.gitFileContentProvider = dependencies.gitFileContentProvider;
    }

    /** The review whose comparison the Changed Files view last applied. */
    getComparisonReview(): LocalPr | undefined {
        return this.comparisonReview;
    }

    dispose(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
        }
        if (this.transitionRetryTimer) {
            clearTimeout(this.transitionRetryTimer);
        }
    }

    /** Restore the persisted active review after Git is ready. */
    private async runRestore(): Promise<void> {
        const active = this.localPrManager.getActiveReview();
        if (!active) {
            await this.clearReviewUi();
            return;
        }
        const restored = active.mode === 'uncommitted'
            // Local is the default worktree; never auto-checkout a saved branch.
            ? await this.reviewUncommitted({ quiet: true }) !== 'failed'
            : await this.transitionToReview(active);
        if (!restored) {
            await this.clearReviewUi();
        }
    }

    private async runTransitionToReview(
        review: LocalPr,
        options: TransitionOptions = {},
        reservedGeneration?: number
    ): Promise<boolean | 'pending'> {
        const generation = reservedGeneration ?? this.transitionCoordinator.beginTransition();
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
                || !this.localPrManager.getReviewById(review.id)) {
                return false;
            }
            if (guarded.status === 'retry') {
                if (this.transitionRetryTimer) {
                    clearTimeout(this.transitionRetryTimer);
                }
                this.transitionRetryTimer = setTimeout(() => {
                    if (this.transitionCoordinator.isCurrent(generation)
                        && this.localPrManager.getReviewById(review.id)) {
                        void this.transitionToReview(review, options, generation);
                    }
                }, 100);
                return 'pending';
            }
            if (!this.transitionCoordinator.isCurrent(generation)
                || !this.transitionCoordinator.inputsAreCurrent(guarded.snapshot)) {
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
            if (!this.localPrManager.setActiveReview(review.id)) {
                return false;
            }
            this.reviewAnchorResolver.applyPreparedState(preparedComments);
            this.changedFilesProvider.applyPreparedState(prepared);
            if (prepared.plan.kind === 'branch') {
                this.localPrManager.updateBranchReviewFallbackCommits(
                    prepared.plan.reviewId,
                    prepared.plan.baseCommit,
                    prepared.plan.targetCommit
                );
            }
            this.comparisonReview = this.localPrManager.getReviewById(review.id);
            // The apply passed the comments-revision check, so it includes
            // every external change noticed before it.
            this.staleReviews.delete(review.id);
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
            this.localPrsProvider.refresh();
            this.localCommentsProvider.refresh();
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

    private async runClearReviewUi(
        reservedGeneration?: number,
        preserveComparison = false
    ): Promise<void> {
        const generation = reservedGeneration ?? this.transitionCoordinator.beginTransition();
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return;
        }
        this.localPrManager.deactivateReview();
        this.reviewAnchorResolver.clear();
        if (preserveComparison) {
            this.changedFilesProvider.clearReviewProgress();
        } else {
            this.comparisonReview = undefined;
            this.changedFilesProvider.clear();
        }
        this.commentController.setReviewableFiles([]);
        this.commentController.loadAllThreads();
        this.localPrsProvider.refresh();
        this.localCommentsProvider.refresh();
        this.fileDecorationProvider.refresh();
        if (preserveComparison) {
            return;
        }
        const currentBranch = await this.gitService.getCurrentBranch();
        if (this.transitionCoordinator.isCurrent(generation)) {
            this.branchSelectorProvider.setReviewState({
                currentBranch: currentBranch ?? '',
                compare: currentBranch ?? '',
                mode: this.localPrManager.getActiveMode(),
            });
        }
    }

    private async getOrCreateUncommittedReview(branch: string): Promise<LocalPr> {
        const existing = this.localPrManager.findReviewByBranch(branch, 'uncommitted');
        return existing ?? this.localPrManager.createUncommittedReview(branch, false);
    }

    private async getOrCreateBranchReview(
        baseBranch: string,
        targetBranch: string
    ): Promise<LocalPr> {
        const existing = this.localPrManager.listReviews().find(review =>
            review.mode === 'branch'
            && review.baseBranch === baseBranch
            && review.targetBranch === targetBranch
        );
        return existing
            ?? this.localPrManager.createBranchReview(baseBranch, targetBranch, false);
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
            Promise<{ review: LocalPr } | { warning: string } | undefined>,
        describe: (review: LocalPr, branch: string, fileCount: number) => string
    ): Promise<ReviewAttempt> {
        const generation = this.transitionCoordinator.beginTransition();
        const branch = await this.gitService.getCurrentBranch();
        if (!this.transitionCoordinator.isCurrent(generation)) {
            return 'superseded';
        }
        if (!branch) {
            if (!options.quiet) {
                vscode.window.showWarningMessage(
                    'Offline Review: no current Git branch (detached HEAD?).'
                );
            }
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
                return 'failed';
            }
            const { review } = found;
            const applied = await this.transitionToReview(
                review,
                { showError: !options.quiet },
                generation
            );
            if (applied === 'pending') {
                return 'pending';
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
            return 'failed';
        }
    }

    private runReviewUncommitted(options: ReviewModeOptions): Promise<ReviewAttempt> {
        return this.openReviewForCurrentBranch(
            options,
            'uncommitted review',
            async branch => ({ review: await this.getOrCreateUncommittedReview(branch) }),
            (_review, branch, count) =>
                `Uncommitted review on ${branch}: ${fileCountLabel(count)}`
        );
    }

    private async resolveBaseBranch(
        compareBranch: string,
        generation?: number
    ): Promise<string | undefined> {
        const branches = await this.gitService.getBranches(true);
        if (generation !== undefined && !this.transitionCoordinator.isCurrent(generation)) {
            return undefined;
        }
        const selected = this.branchSelectorProvider.getSourceBranch()
            || this.localPrManager.getPreferredBaseBranch();
        let base = selected && branches.includes(selected) ? selected : undefined;

        if (!base) {
            base = await this.gitService.getPrimaryBranch(branches, undefined, {
                allowUnavailable: false,
                localFallback: false,
            });
        }
        if (!base) {
            base = await this.gitService.getSoleLocalBranch(compareBranch);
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
            this.localPrManager.setPreferredBaseBranch(base);
        }
        return base;
    }

    private runReviewActiveBranch(options: ReviewModeOptions): Promise<ReviewAttempt> {
        return this.openReviewForCurrentBranch(
            options,
            'branch review',
            async (branch, generation) => {
                const base = await this.resolveBaseBranch(branch, generation);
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
            }
        );
    }

    private async runActivateReviewFromUi(review: LocalPr): Promise<void> {
        const generation = this.transitionCoordinator.beginTransition();
        if (review.mode === 'branch') {
            await this.transitionToReview(review, {}, generation);
            return;
        }

        const currentBranch = await this.gitService.getCurrentBranch();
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
    }

    /** Explicit refresh: reload the active review's comments now. */
    reloadCommentsFromDisk(): void {
        const active = this.localPrManager.getActiveReview();
        if (active) {
            void this.reloadActiveReview(active);
        } else {
            this.localCommentsProvider.refresh();
        }
    }

    /**
     * A review's comments changed on disk (debounced watcher event). Reload
     * it when no review operation is in flight: a transition that is running
     * may be the user's switch to another review, which a background reload
     * must not supersede. The mark stays until a reload actually applies.
     */
    markCommentsStale(reviewId: string): void {
        this.staleReviews.add(reviewId);
        this.flushStaleReviews();
    }

    private flushStaleReviews(): void {
        if (this.activeOperations > 0 || this.staleReviews.size === 0) {
            return;
        }
        const active = this.localPrManager.getActiveReview();
        for (const reviewId of [...this.staleReviews]) {
            // Opening an inactive review later reads its comments afresh.
            if (reviewId !== active?.id) {
                this.staleReviews.delete(reviewId);
            }
        }
        if (active && this.staleReviews.delete(active.id)) {
            // Taken now; a reload that is superseded puts the mark back. A
            // reload that fails outright does not, or it would retry forever.
            void this.reloadActiveReview(active);
        } else {
            this.localCommentsProvider.refresh();
        }
    }

    private reloadActiveReview(active: LocalPr): Promise<void> {
        return this.track(async () => {
            const generation = this.transitionCoordinator.beginTransition();
            await this.runTransitionToReview(active, {
                ensureCommentsFile: false,
                showError: false,
            }, generation);
            if (!this.transitionCoordinator.isCurrent(generation)
                && this.localPrManager.getActiveReview()?.id === active.id) {
                // Superseded by something that may not have reloaded it.
                this.staleReviews.add(active.id);
            }
        });
    }

    /** Run a review operation; stale reloads flush once none remain. */
    private async track<T>(operation: () => Promise<T>): Promise<T> {
        this.activeOperations++;
        try {
            return await operation();
        } finally {
            this.activeOperations--;
            this.flushStaleReviews();
        }
    }

    restore(): Promise<void> {
        return this.track(() => this.runRestore());
    }

    transitionToReview(
        review: LocalPr,
        options: TransitionOptions = {},
        reservedGeneration?: number
    ): Promise<boolean | 'pending'> {
        return this.track(() => this.runTransitionToReview(review, options, reservedGeneration));
    }

    clearReviewUi(reservedGeneration?: number, preserveComparison = false): Promise<void> {
        return this.track(() => this.runClearReviewUi(reservedGeneration, preserveComparison));
    }

    reviewUncommitted(options: ReviewModeOptions = {}): Promise<ReviewAttempt> {
        return this.track(() => this.runReviewUncommitted(options));
    }

    reviewActiveBranch(options: ReviewModeOptions = {}): Promise<ReviewAttempt> {
        return this.track(() => this.runReviewActiveBranch(options));
    }

    /** Includes the modal choice for another branch's uncommitted review. */
    activateReviewFromUi(review: LocalPr): Promise<void> {
        return this.track(() => this.runActivateReviewFromUi(review));
    }

    handleWorktreeSelectionChanged(): Promise<void> {
        return this.track(() => this.runWorktreeSelectionChanged());
    }

    handleHeadChanged(): Promise<void> {
        return this.track(() => this.runHeadChanged());
    }

    /** Refresh views that show comment counts after a comment mutation. */
    refreshCommentUi(): void {
        this.localCommentsProvider.refresh();
        this.fileDecorationProvider.refresh();
        this.changedFilesProvider.fireChange();
    }

    /** A saved document may change an uncommitted review's working tree. */
    handleDocumentSaved(document: vscode.TextDocument): void {
        const selectedWorktreeRoot = this.gitService.getSelectedWorktreeRoot();
        const relevantSource = document.uri.scheme !== 'file'
            || relativePathInRoot(document.uri.fsPath, selectedWorktreeRoot);
        const active = this.localPrManager.getActiveReview();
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
            const current = this.localPrManager.getActiveReview();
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
    private async runWorktreeSelectionChanged(): Promise<void> {
        const selectionGeneration = ++this.worktreeSelectionGeneration;
        const initiatingReviewId = this.localPrManager.getActiveReview()?.id;
        if (!initiatingReviewId) {
            await this.clearReviewUi();
            this.branchSelectorProvider.refresh();
            this.fileDecorationProvider.refresh();
            return;
        }
        const applySelectedMode = (): Promise<ReviewAttempt> =>
            this.localPrManager.getActiveMode() === 'uncommitted'
                ? this.reviewUncommitted({ quiet: true })
                : this.reviewActiveBranch({ quiet: true });
        let result = await applySelectedMode();
        if (selectionGeneration !== this.worktreeSelectionGeneration) {
            return;
        }

        const appliedPlan = this.changedFilesProvider.getDiffPlan();
        if (result === 'superseded'
            && appliedPlan?.worktreeRoot !== this.gitService.getSelectedWorktreeRoot()) {
            // A background event raced the selector. Retry once so the
            // latest selected checkout remains authoritative, unless a
            // destructive command deliberately made the UI inactive.
            if (this.localPrManager.getActiveReview()?.id !== initiatingReviewId) {
                return;
            }
            result = await applySelectedMode();
            if (selectionGeneration !== this.worktreeSelectionGeneration) {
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
        if (!this.localPrManager.getActiveReview()) {
            void this.clearReviewUi();
            return;
        }
        if (!branch) {
            // Reserve immediately so any in-flight transition for the former
            // branch cannot publish after the checkout becomes detached.
            this.transitionCoordinator.beginTransition();
            if (this.localPrManager.getActiveMode() === 'uncommitted') {
                void this.clearReviewUi();
                void vscode.window.showWarningMessage(
                    'Offline Review: uncommitted reviews are unavailable while HEAD is detached. '
                        + 'Check out a branch to continue.'
                );
            }
            return;
        }

        if (this.localPrManager.getActiveMode() === 'uncommitted') {
            // This path reserves its generation before the first Git await,
            // so rapid B -> C checkouts cannot let B cancel C.
            void this.reviewUncommitted({ quiet: true });
        } else {
            void this.reviewActiveBranch({ quiet: true });
        }
    }

    private async runHeadChanged(): Promise<void> {
        if (!this.gitService.isLocalWorktreeSelected()) {
            return;
        }
        const active = this.localPrManager.getActiveReview();
        if (!active) {
            return;
        }
        if (active.mode === 'uncommitted' && !await this.gitService.getCurrentBranch()) {
            await this.clearReviewUi();
            return;
        }
        await this.transitionToReview(active);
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
