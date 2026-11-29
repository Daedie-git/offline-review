import * as path from 'path';
import * as vscode from 'vscode';
import { ReviewAnchorResolver } from '../comments/reviewAnchorResolver';
import { ReviewCommentController } from '../comments/commentController';
import { ReviewFileDecorationProvider } from '../decorations/fileDecorationProvider';
import { GitFileContentProvider } from '../git/gitFileContentProvider';
import { GitCheckoutChange, GitService, RemoteBranchesUnavailableError } from '../git/gitService';
import { ReviewRegistry } from '../services/reviewRegistry';
import { ReviewInputSnapshot, ReviewTransitionCoordinator } from '../services/reviewTransitionCoordinator';
import { StorageService } from '../storage/storageService';
import {
    BranchDiffPlan,
    DiffPlan,
    formatReviewLabel,
    PreparedDiffState,
    PreparedReviewCommentState,
    Review,
    ReviewMode,
    WorktreeDiffPlan,
} from '../types';
import { errorMessage } from '../util/guards';
import { BranchSelectorWebviewProvider } from '../views/branchSelectorWebviewProvider';
import { ChangedFilesProvider } from '../views/changedFilesProvider';
import { ReviewCommentsProvider } from '../views/reviewCommentsProvider';
import { ReviewsProvider } from '../views/reviewsProvider';
import { Ownership, RefreshResult, RequestResult, RequestScheduler } from './requestScheduler';

export interface TransitionOptions {
    ensureCommentsFile?: boolean;
    showError?: boolean;
    /**
     * Record the review as this workspace's active one (default). Background
     * refreshes pass false: they must not overwrite another window's choice.
     */
    persistSelection?: boolean;
    /** An automatic branch follow changes the shared pointer only if it still owns it. */
    replacePersistedId?: string;
}

export interface ReviewModeOptions {
    quiet?: boolean;
}

type ModeIntent = { kind: 'mode'; mode: ReviewMode; options: ReviewModeOptions };
/** The checkout a deletion was made against: worktree, branch and HEAD. */
type DeletionPremise = {
    root: string;
    branch: string;
    /** HEAD at deletion, once resolved. */
    head?: string;
    /** Follow notices seen up to the deletion: those follows were pending. */
    notice: number;
    /** The checkout at deletion was read with no notice in between. */
    resolved: boolean;
};
type CheckoutIntent = { kind: 'checkout'; inherited?: ModeIntent; excluded: Set<string> };
type Intent = ModeIntent | CheckoutIntent | { kind: 'saved-branch' } | { kind: 'saved-worktree'; root: string; switchingTo?: string };
type Work = Ownership<Intent>;
const CHECKOUT = 'checkout';
const HEAD = 'head';
const WORKTREE_SELECTION = 'worktree-selection';
const REFS_CHECK_DEBOUNCE_MS = 500;
const REFS_CHECK_MAX_WAIT_MS = 2000;
const COMMENTS_RETRY_MS = 200;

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
 * UI requests own publication until they finish or are revoked. Git and
 * filesystem notices only enqueue refresh work; they never take ownership
 * from a request that is still valid.
 */
/** Endpoint re-checks per preparation when notices keep arriving. */
const MAX_REVERIFY_PASSES = 3;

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

    private readonly scheduler = new RequestScheduler<Intent>();
    private refsNotice = 0;
    /** When the oldest not-yet-checked repository notice arrived. */
    private refsPendingSince: number | undefined;
    private refsCheckRunning = false;
    /** Counts notices that trigger background follows (saves, repository state). */
    private followNotices = 0;
    /** Oldest notice a queued refs / save follow stands for. */
    private refsPendingNotice: number | undefined;
    private readonly savePendingNotices = new Map<string, number>();
    /** Comparisons deleted while background follows were pending. */
    /**
     * Comparisons deleted while background follows were pending, keyed by
     * identity, with the worktree they were deleted against and the HEAD the
     * first follow saw. An exclusion lasts while that checkout is unchanged;
     * a new branch or HEAD, a selection change or an explicit request ends it.
     */
    private readonly deletedComparisons = new Map<string, DeletionPremise>();
    private refsCheckAgain = false;
    private comparisonReview: Review | undefined;
    private readonly choiceTargets = new WeakMap<Work, ReadonlyMap<string, string>>();
    private readonly appliedCommentsRevisions = new Map<string, number>();
    /** Outage-interrupted comment reloads: review id to the worktree root it can follow. */
    private readonly interruptedCommentReloads = new Map<string, string>();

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

    dispose(): void {
        this.scheduler.dispose();
        this.appliedCommentsRevisions.clear();
        this.interruptedCommentReloads.clear();
    }

    /** Start an explicit request without giving callers control of its ownership. */
    private request(task: (work: Work) => Promise<RequestResult>, intent?: Intent): Promise<RequestResult> {
        return this.scheduler.run(intent, async work => {
            const result = await task(work);
            if (intent && work.current && result === 'applied') this.scheduler.discard(CHECKOUT);
            return result;
        });
    }

    /** A confirmation does not own the session until the user accepts it. */
    confirmChange(prompt: string, choice: string, onConfirm: (work: Work) => Promise<RequestResult>): Promise<RequestResult> {
        return this.scheduler.confirm(
            async () => await vscode.window.showWarningMessage(prompt, { modal: true }, choice) === choice,
            onConfirm
        );
    }

    /** Exclude this identity only from checkout work already pending at deletion. */
    /**
     * Called synchronously when a deletion commits, before any await, so no
     * pending follow can run in between: excludes the review from the
     * checkout task pending now and, if a background follow is pending,
     * records a provisional exclusion for the selected worktree. Returns that
     * entry so resolveDeletionPremise can refine it; tasks created later are
     * never touched.
     */
    reviewDeleted(review: Review): DeletionPremise | undefined {
        const identity = review.mode === 'branch'
            ? comparisonIdentity(review.targetBranch, review.baseBranch)
            : comparisonIdentity(review.branch);
        const checkout = this.scheduler.refreshIntent(CHECKOUT);
        if (checkout?.kind === 'checkout') {
            checkout.excluded.add(identity);
        }
        // An outage-interrupted comment reload can follow a checkout move it
        // finds on recovery, so it is pending follow work too.
        const followPending = this.scheduler.hasPending('save:') || this.scheduler.hasPending('refs')
            || [...this.interruptedCommentReloads.values()].includes(this.gitService.getSelectedWorktreeRoot());
        if (review.mode !== 'uncommitted' || !followPending) return undefined;
        const entry: DeletionPremise = {
            root: this.gitService.getSelectedWorktreeRoot(),
            branch: review.branch,
            notice: this.followNotices,
            resolved: false,
        };
        this.deletedComparisons.set(identity, entry);
        return entry;
    }

    /**
     * Read the checkout the provisional exclusion was made against. Another
     * branch there drops it; an unreadable checkout keeps it with an unknown
     * HEAD (pinned at the first observing follow). Only that same entry is
     * changed: a newer one for the identity is left alone.
     */
    async resolveDeletionPremise(review: Review, entry: DeletionPremise | undefined): Promise<void> {
        if (!entry || review.mode !== 'uncommitted') return;
        const identity = comparisonIdentity(review.branch);
        // The read describes the checkout at deletion only if no new notice
        // (a possible new checkout) arrived while it ran.
        const unchanged = (): boolean =>
            this.deletedComparisons.get(identity) === entry && this.followNotices === entry.notice;
        let branch: string | undefined;
        try {
            branch = await this.gitService.getCurrentBranch();
        } catch {
            return; // unresolved: the follow pending at deletion pins it
        }
        if (branch !== review.branch) {
            // Another branch observed there ends the exclusion, as anywhere
            // else; notices during the read do not change that.
            if (this.deletedComparisons.get(identity) === entry) this.deletedComparisons.delete(identity);
            return;
        }
        if (!unchanged()) return;
        let head: string;
        try {
            head = await this.gitService.getCommitHash('HEAD', entry.root);
        } catch {
            return;
        }
        if (!unchanged() || entry.resolved) return;
        entry.head = head;
        entry.resolved = true;
    }

    restore(): Promise<RefreshResult> {
        return this.scheduleRestore('startup');
    }

    restoreLate(): Promise<RefreshResult> {
        return this.scheduleRestore('late-repository');
    }

    private scheduleRestore(key: string): Promise<RefreshResult> {
        const active = this.reviewRegistry.getActiveReview();
        const mode = active?.mode ?? this.reviewRegistry.getActiveMode();
        const intent: ModeIntent | undefined = (!active && this.reviewRegistry.isFirstUse()) || active?.mode === 'uncommitted'
            ? { kind: 'mode', mode, options: { quiet: true } } : undefined;
        return this.scheduler.enqueue(key, async work => {
            if (this.changedFilesProvider.getDiffPlan()) return 'applied';
            const saved = this.reviewRegistry.getActiveReview();
            if (!saved && !this.reviewRegistry.isFirstUse()) return await this.clearReviewUi(work);
            const result = saved?.mode === 'branch'
                ? await this.prepareAndApply(saved, { showError: false }, work)
                : await this.openMode(saved?.mode ?? this.reviewRegistry.getActiveMode(), { quiet: true }, work);
            if (result === 'failed' && work.current) {
                await this.clearReviewUi(work, false, { keepActiveReview: Boolean(saved) });
            }
            return result;
        }, { intent });
    }

    transitionToReview(review: Review, options: TransitionOptions = {}, work?: Work): Promise<RequestResult> {
        return work ? this.prepareAndApply(review, options, work)
            : this.request(owner => this.prepareAndApply(review, options, owner));
    }

    private async prepareAndApply(
        review: Review,
        options: TransitionOptions,
        work: Work
    ): Promise<RequestResult> {
        work.targetReviewId = review.id;
        let publishing = false;
        let pendingComments: PreparedReviewCommentState | undefined;
        const discardComments = () => {
            if (pendingComments) this.reviewAnchorResolver.discardPreparedState?.(pendingComments);
            pendingComments = undefined;
        };
        work.signal.addEventListener('abort', discardComments);
        try {
            const prepare = async () => {
                discardComments();
                const notice = this.refsNotice;
                const current = this.gitService.getCurrentBranch();
                const [prepared, currentBranch] = await Promise.all([
                    this.changedFilesProvider.prepareRefresh(review, work.signal),
                    review.mode === 'branch' ? current.catch(() => undefined) : current,
                ]);
                if (!work.current) return undefined;
                const preparedComments = await this.reviewAnchorResolver.prepare(prepared.plan, prepared.files, undefined, work.signal);
                pendingComments = preparedComments;
                if (!work.current) discardComments();
                return { prepared, currentBranch, preparedComments, notice };
            };
            let guarded;
            let verifiedNotice: number;
            for (;;) {
                if (!work.current) return 'superseded';
                if (!this.reviewRegistry.getReviewById(review.id)) return 'failed';
                const root = this.gitService.getSelectedWorktreeRoot();
                const ownsRoot = () => work.current && this.gitService.getSelectedWorktreeRoot() === root;
                guarded = await this.transitionCoordinator.prepareStable({
                    isCurrent: ownsRoot,
                    reviewId: review.id,
                    worktreeRoot: review.mode === 'uncommitted' ? root : undefined,
                    prepare,
                });
                if (!ownsRoot() || guarded.status === 'superseded') return 'superseded';
                if (guarded.status === 'retry') {
                    discardComments();
                    await work.delay(100);
                    continue;
                }
                if (!guarded.value) return 'failed';
                verifiedNotice = guarded.value.notice;
                let matches = true;
                // A notice can arrive during verification itself. Recheck Git,
                // not the file scan, a bounded number of times: status notices
                // can arrive faster than a check, and must not keep a request
                // from ever resolving. If the last check matched, publish; a
                // later move is still caught by the refs refresh that notice
                // queued, which runs once this request resolves.
                let passes = 0;
                while (verifiedNotice !== this.refsNotice && matches && passes < MAX_REVERIFY_PASSES) {
                    passes++;
                    verifiedNotice = this.refsNotice;
                    matches = await this.matchesCheckout(guarded.value.prepared.plan);
                    if (!ownsRoot()) return 'superseded';
                }
                if (matches && this.transitionCoordinator.inputsAreCurrent(guarded.snapshot)) break;
                discardComments();
                await work.delay(100);
            }
            if (!this.reviewRegistry.getReviewById(review.id)) return 'failed';
            const { prepared, currentBranch, preparedComments } = guarded.value;
            if (options.ensureCommentsFile !== false) {
                this.storageService.ensureCommentsFileForReview(review.id);
            }
            if (!work.current) return 'superseded';
            if (!this.transitionCoordinator.inputsAreCurrent(guarded.snapshot)) return 'failed';
            if (options.persistSelection === false) {
                // Not recording a selection means no registry write to fail
                // on a deleted review; check that it still exists instead.
                this.reviewRegistry.reloadFromDisk();
            }
            const owned = options.persistSelection === false
                ? this.reviewRegistry.getReviewById(review.id) !== undefined
                : this.reviewRegistry.setActiveReview(review.id, options.replacePersistedId);
            if (!owned) {
                return 'failed';
            }
            publishing = true;
            const appliedComments = prepared.plan.kind === 'worktree' && this.reviewAnchorResolver.applyVerifiedState
                ? this.reviewAnchorResolver.applyVerifiedState(preparedComments)
                : this.reviewAnchorResolver.applyPreparedState(preparedComments);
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
            this.appliedCommentsRevisions.set(review.id, guarded.snapshot.commentsRevision);
            this.interruptedCommentReloads.delete(review.id);
            this.commentController.setReviewableFiles(
                prepared.files.map(file => file.filePath),
                prepared.files
                    .filter(file => file.status === 'deleted')
                    .map(file => file.filePath)
            );
            this.commentController.loadAllThreads(prepared.plan, appliedComments);
            this.branchSelectorProvider.setReviewState({
                review,
                currentBranch: currentBranch ?? '',
            });
            this.reviewsProvider.refresh();
            this.reviewCommentsProvider.refresh();
            this.fileDecorationProvider.refresh();
            return 'applied';
        } catch (error: unknown) {
            if (!work.current) return 'superseded';
            if (publishing) {
                // The choice is already committed. Leave the failed-restore UI,
                // not an interactive comparison belonging to the old review.
                if (work.intent?.kind !== 'checkout') this.scheduler.discard(CHECKOUT);
                await this.clearReviewUi(work, false, { keepActiveReview: true });
                if (!work.current) return 'superseded';
            }
            if (options.showError !== false) {
                vscode.window.showErrorMessage(`Offline Review refresh failed: ${errorMessage(error)}`);
            }
            return 'failed';
        } finally {
            work.signal.removeEventListener('abort', discardComments);
            discardComments();
        }
    }

    async clearReviewUi(
        work?: Work,
        preserveComparison = false,
        { keepActiveReview = false }: { keepActiveReview?: boolean } = {}
    ): Promise<RequestResult> {
        if (!work) return this.request(owner => this.clearReviewUi(owner, preserveComparison, { keepActiveReview }));
        if (!work.current) return 'superseded';
        work.intent = undefined;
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
            this.scheduler.discard(CHECKOUT);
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
        if (preserveComparison) return 'applied';
        // Only a label: Git being unavailable must not stop the cleanup.
        const currentBranch = await this.gitService.getCurrentBranch().catch(() => undefined);
        if (!work.current) return 'superseded';
        const saved = keepActiveReview ? this.reviewRegistry.getActiveReview() : undefined;
        this.branchSelectorProvider.setReviewState(saved
            ? { review: saved, currentBranch: currentBranch ?? '' }
            : { currentBranch: currentBranch ?? '', compare: currentBranch ?? '', mode: this.reviewRegistry.getActiveMode() });
        return 'applied';
    }

    private rememberChoiceTargets(work: Work): void {
        this.reviewRegistry.reloadFromDisk();
        this.choiceTargets.set(work, new Map(this.reviewRegistry.listReviews().map(review => [reviewIdentity(review), review.id])));
    }

    private existingChoiceTarget(work: Work, branch: string, base?: string): Review | undefined {
        const previousId = this.choiceTargets.get(work)?.get(comparisonIdentity(branch, base));
        if (!previousId) return undefined;
        this.reviewRegistry.reloadFromDisk();
        const review = this.reviewRegistry.getReviewById(previousId);
        // If this comparison existed when the request started, never create
        // it again for that request after the saved review was deleted.
        if (!review) {
            work.revoke();
            work.signal.throwIfAborted();
        }
        return review;
    }

    private async getOrCreateUncommittedReview(branch: string, work: Work): Promise<Review> {
        const existing = this.existingChoiceTarget(work, branch) ?? this.reviewRegistry.findReviewByBranch(branch, 'uncommitted');
        return existing ?? this.reviewRegistry.createUncommittedReview(branch, false, work.signal);
    }

    private async getOrCreateBranchReview(baseBranch: string, targetBranch: string, work: Work, targetFallback?: string): Promise<Review> {
        const existing = this.existingChoiceTarget(work, targetBranch, baseBranch) ?? this.reviewRegistry.listReviews().find(review =>
            review.mode === 'branch' && review.baseBranch === baseBranch && review.targetBranch === targetBranch
        );
        if (existing) return existing;
        if (!targetFallback) return this.reviewRegistry.createBranchReview(baseBranch, targetBranch, false, work.signal);
        const root = this.gitService.getSelectedWorktreeRoot();
        const [baseCommit, targetCommit] = await Promise.all([
            this.gitService.getCommitHash(baseBranch, root),
            this.gitService.verifyComparisonCommit(targetBranch, targetFallback, root),
        ]);
        work.signal.throwIfAborted();
        return this.reviewRegistry.createBranchReviewFromCommits(baseBranch, targetBranch, baseCommit, targetCommit);
    }

    private requestMode(mode: ReviewMode, options: ReviewModeOptions): Promise<RequestResult> {
        return this.request(work => {
            this.rememberChoiceTargets(work);
            return this.openMode(mode, options, work);
        }, { kind: 'mode', mode, options });
    }

    reviewUncommitted(options: ReviewModeOptions = {}): Promise<RequestResult> {
        return this.requestMode('uncommitted', options);
    }

    reviewActiveBranch(options: ReviewModeOptions = {}): Promise<RequestResult> {
        return this.requestMode('branch', options);
    }

    private async openMode(
        mode: ReviewMode,
        options: ReviewModeOptions,
        work: Work,
        replacePersistedId?: string,
        pickedBase?: string
    ): Promise<RequestResult> {
        try {
            const branch = await this.gitService.getCurrentBranch();
            if (!work.current) return 'superseded';
            if (!branch) {
                if (!options.quiet) vscode.window.showWarningMessage('Offline Review: no current Git branch (detached HEAD?).');
                return 'failed';
            }
            const base = mode === 'branch'
                ? pickedBase ?? await this.resolveBaseBranch(branch, work, { offline: options.quiet === true }) : undefined;
            if (!work.current) return 'superseded';
            if (mode === 'branch' && !base) {
                if (!options.quiet) vscode.window.showWarningMessage(
                    'Offline Review: no primary/base branch found. Fetch remote metadata or select a base branch.'
                );
                return 'failed';
            }
            if (work.intent?.kind === 'checkout' && work.intent.excluded.has(comparisonIdentity(branch, base))) {
                return 'superseded';
            }
            // An explicit open observed this checkout's branch: exclusions made
            // there for another branch end.
            this.expireExclusions(this.gitService.getSelectedWorktreeRoot(), branch);
            const review = base ? await this.getOrCreateBranchReview(base, branch, work)
                : await this.getOrCreateUncommittedReview(branch, work);
            if (!work.current) return 'superseded';
            const result = await this.prepareAndApply(review, { showError: !options.quiet, replacePersistedId }, work);
            if (work.current && result === 'applied' && !options.quiet) {
                const count = fileCountLabel(this.changedFilesProvider.getAllFilePaths().length);
                const suffix = base === branch ? ' (intentional primary-branch self-review)' : '';
                vscode.window.showInformationMessage(base
                    ? `Branch review: ${formatReviewLabel(review)} — ${count}${suffix}`
                    : `Uncommitted review on ${branch}: ${count}`);
            }
            return result;
        } catch (error: unknown) {
            if (!work.current) return 'superseded';
            if (!options.quiet) vscode.window.showErrorMessage(`Could not open ${mode} review: ${errorMessage(error)}`);
            return 'failed';
        }
    }

    private async resolveBaseBranch(
        compareBranch: string,
        work?: Work,
        { offline = false }: { offline?: boolean } = {}
    ): Promise<string | undefined> {
        const branches = await this.gitService.getBranches(true).catch(error => {
            if (error instanceof RemoteBranchesUnavailableError) return error.localBranches;
            throw error;
        });
        if (work && !work.current) {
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
        if (work && !work.current) return undefined;
        if (!base) {
            const sole = await this.gitService.getSoleLocalBranch(compareBranch);
            if (work && !work.current) return undefined;
            // Compare against the locally available upstream of the sole base.
            const upstream = sole ? await this.gitService.getUpstreamBranch(sole).catch(() => undefined) : undefined;
            base = upstream && upstream !== compareBranch && branches.includes(upstream) ? upstream : sole;
        }
        if (work && !work.current) return undefined;
        if (!base) {
            const localBranches = await this.gitService.getBranches(false);
            if (localBranches.length === 1 && localBranches[0] === compareBranch) {
                base = compareBranch;
            }
        }
        if (work && !work.current) {
            return undefined;
        }
        return base;
    }

    activateReviewFromUi(review: Review): Promise<RequestResult> {
        if (review.mode === 'branch') {
            return this.request(work => this.prepareAndApply(review, {}, work), { kind: 'saved-branch' });
        }
        const intent: Intent = { kind: 'saved-worktree', root: this.gitService.getSelectedWorktreeRoot() };
        return this.request(async work => {
            this.rememberChoiceTargets(work);
            work.targetReviewId = review.id;
            const ownsWorktree = () => work.current && this.gitService.getSelectedWorktreeRoot() === intent.root;
            try {
                const current = await this.gitService.getCurrentBranch();
                if (!ownsWorktree()) return 'superseded';
                if (current === review.branch) return await this.prepareAndApply(review, {}, work);
                const openCurrent = current ? `Open ${current} (Recommended)` : undefined;
                const switchSaved = `Switch to ${review.branch}`;
                const answer = await vscode.window.showWarningMessage(
                    `This uncommitted review belongs to "${review.branch}", but `
                        + `${current ? `"${current}" is checked out` : 'HEAD is detached'}.`,
                    { modal: true },
                    ...(openCurrent ? [openCurrent, switchSaved, 'Cancel'] : [switchSaved, 'Cancel'])
                );
                if (!ownsWorktree()) return 'superseded';
                if (answer === openCurrent && current) {
                    work.intent = { kind: 'mode', mode: 'uncommitted', options: {} };
                    return await this.openMode('uncommitted', {}, work);
                }
                if (answer !== switchSaved) return 'failed';
                this.reviewRegistry.reloadFromDisk();
                const saved = this.reviewRegistry.getReviewById(review.id);
                if (saved?.mode !== 'uncommitted') return 'failed';
                intent.switchingTo = review.branch;
                await this.gitService.checkoutBranch(review.branch, work.signal, intent.root);
                if (!ownsWorktree()) return 'superseded';
                return await this.prepareAndApply(saved, {}, work);
            } catch (error: unknown) {
                if (!ownsWorktree()) return 'superseded';
                vscode.window.showErrorMessage(`Could not open ${formatReviewLabel(review)}: ${errorMessage(error)}`);
                return 'failed';
            }
        }, intent);
    }

    reloadCommentsFromDisk(): Promise<RequestResult> {
        return this.request(async work => {
            const plan = this.changedFilesProvider.getDiffPlan();
            if (!plan) this.reviewRegistry.reloadFromDisk();
            const active = this.reviewRegistry.getActiveReview();
            if (active) return plan
                ? this.prepareAndApply(active, { ensureCommentsFile: false, showError: false }, work)
                : this.retryActiveReview(active, work);
            if (!plan) return this.clearReviewUi(work);
            this.reviewCommentsProvider.refresh();
            return 'applied';
        });
    }

    /**
     * `onlyInterrupted` marks the delayed outage retry: it finishes that
     * interruption only, and does nothing once a notice completed the reload.
     */
    markCommentsStale(reviewId: string, delay = 0, onlyInterrupted = false): Promise<RefreshResult> {
        const revision = this.storageService.getReviewRevision(reviewId);
        return this.scheduler.enqueue(`comments:${reviewId}`, async work =>
            onlyInterrupted && !this.interruptedCommentReloads.has(reviewId)
                ? 'applied'
                : this.reloadStaleComments(reviewId, revision, work), {
            delay, serialize: true,
        });
    }

    private retryInterruptedComments(reviewId: string, worktreeRoot: string): RequestResult {
        this.interruptedCommentReloads.set(reviewId, worktreeRoot);
        // Git can recover without sending another notice. Delay outside the scheduler slot.
        void this.markCommentsStale(reviewId, REFS_CHECK_MAX_WAIT_MS, true);
        return 'superseded';
    }

    private async reloadStaleComments(reviewId: string, revision: number, work: Work): Promise<RequestResult> {
        const active = this.reviewRegistry.getActiveReview();
        if (active?.id !== reviewId) {
            this.interruptedCommentReloads.delete(reviewId);
            this.reviewCommentsProvider.refresh();
            return 'applied';
        }
        const prepared = this.changedFilesProvider.getPreparedState();
        const interrupted = this.interruptedCommentReloads.has(reviewId);
        if (!interrupted && (this.appliedCommentsRevisions.get(reviewId) ?? -1) >= revision
            && (!prepared || !this.reviewAnchorResolver.hasPendingVerification?.(prepared.plan))) return 'applied';
        if (!prepared || prepared.plan.reviewId !== reviewId) return 'failed';
        const { plan, files } = prepared;
        if (interrupted && plan.kind === 'worktree') {
            const checkout = await this.gitService.checkoutState(plan.worktreeRoot, plan.branch, plan.headCommit);
            if (!this.ownsComparison(work, active, plan)) return 'superseded';
            if (checkout === 'unknown') return this.retryInterruptedComments(reviewId, plan.worktreeRoot);
            if (checkout === 'moved') {
                this.interruptedCommentReloads.delete(reviewId);
                // The move may have happened during the outage, unseen by the
                // refs check; let it follow the checkout now.
                this.handleRepositoryStateChanged();
                return 'superseded';
            }
        }
        while (this.ownsComparison(work, active, plan)) {
            const notice = this.refsNotice;
            const inputs = this.transitionCoordinator.captureInputs(reviewId, plan.kind === 'worktree' ? plan.worktreeRoot : undefined);
            const unchanged = plan.kind !== 'worktree' || await this.worktreeFilesUnchanged(active, plan, files, work);
            if (!this.ownsComparison(work, active, plan)) return 'superseded';
            if (this.transitionCoordinator.inputsAreCurrent(inputs)) {
                if (!unchanged) {
                    return this.prepareAndApply(active, { ensureCommentsFile: false, showError: false, persistSelection: false }, work);
                }
                const applied = await this.reloadCommentsInPlace(active, plan, files, inputs, work, false, notice);
                if (applied === 'checkout-unknown') {
                    return plan.kind === 'worktree' ? this.retryInterruptedComments(reviewId, plan.worktreeRoot) : 'superseded';
                }
                if (applied === 'checkout-moved') return 'superseded';
                if (applied) return 'applied';
            }
            await work.delay(COMMENTS_RETRY_MS);
        }
        return 'superseded';
    }

    /**
     * An uncommitted review's file list and checkout can change behind it
     * (another window or tool edits files, a linked checkout moves). A
     * comment reload must not resolve against the old list or checkout.
     */
    private async worktreeFilesUnchanged(
        active: Review,
        plan: WorktreeDiffPlan,
        files: PreparedDiffState['files'],
        work: Work,
        { trustCheckoutOnScanFailure = true }: { trustCheckoutOnScanFailure?: boolean } = {}
    ): Promise<boolean> {
        let fresh: PreparedDiffState;
        try {
            fresh = await this.changedFilesProvider.prepareRefresh(active, work.signal);
        } catch {
            // The file list cannot be checked right now (say, a locked Git
            // index). A comment reload may still use the known files while
            // the checkout is unchanged; other callers assume a change.
            return work.current && trustCheckoutOnScanFailure
                && this.gitService.isCheckoutAt(plan.worktreeRoot, plan.branch, plan.headCommit);
        }
        if (fresh.plan.kind !== 'worktree' || fresh.plan.worktreeRoot !== plan.worktreeRoot
            || fresh.plan.branch !== plan.branch || fresh.plan.headCommit !== plan.headCommit
            || fresh.files.length !== files.length) return false;
        // JSON keeps paths containing separators and distinct Unicode spellings separate.
        const key = (file: PreparedDiffState['files'][number]) => JSON.stringify([file.status, file.oldFilePath, file.filePath]);
        const before = new Set(files.map(key));
        return fresh.files.every(file => before.has(key(file)));
    }

    private ownsComparison(work: Work, active: Review, plan: DiffPlan | undefined): boolean {
        return work.current && this.changedFilesProvider.getDiffPlan() === plan
            && this.reviewRegistry.getActiveReview()?.id === active.id;
    }

    /** Re-read comments without invalidating the plan or recording a selection. */
    private async reloadCommentsInPlace(
        active: Review, plan: DiffPlan, files: PreparedDiffState['files'], inputs: ReviewInputSnapshot, work: Work,
        verification = false, notice = this.refsNotice
    ): Promise<boolean | 'checkout-moved' | 'checkout-unknown'> {
        const comments = await this.reviewAnchorResolver.prepare(plan, files, undefined, work.signal);
        try {
            if (this.ownsComparison(work, active, plan) && plan.kind === 'worktree'
                && notice !== this.refsNotice && !this.gitService.isLocalWorktreeSelected()) {
                // A status-only notice is not evidence of a move. Recheck at most
                // once more if one arrives during the first lookup.
                for (let attempt = 0; attempt < 2; attempt++) {
                    const verifyingNotice = this.refsNotice;
                    const checkout = await this.gitService.checkoutState(plan.worktreeRoot, plan.branch, plan.headCommit);
                    if (!this.ownsComparison(work, active, plan)) return false;
                    if (checkout === 'moved') return 'checkout-moved';
                    if (checkout === 'unknown') return 'checkout-unknown';
                    if (verifyingNotice === this.refsNotice) break;
                }
            }
            if (!this.ownsComparison(work, active, plan) || !this.transitionCoordinator.inputsAreCurrent(inputs)) {
                return false;
            }
            if (!verification && plan.kind === 'worktree') {
                // Document changes reproject their anchors when VS Code delivers the new text.
                this.gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot);
            }
            if (plan.kind === 'worktree' && this.reviewAnchorResolver.applyVerifiedState) {
                const applied = this.reviewAnchorResolver.applyVerifiedState(comments);
                if (verification) this.commentController.reconcileProjections(plan, applied);
                else this.commentController.loadAllThreads(plan, applied);
            } else {
                this.commentController.loadAllThreads(plan, this.reviewAnchorResolver.applyPreparedState(comments));
            }
            // Placement-only checks do not validate the list for a comment notice.
            if (!verification) {
                this.appliedCommentsRevisions.set(active.id, inputs.commentsRevision);
                this.interruptedCommentReloads.delete(active.id);
            }
            this.refreshCommentUi();
            return true;
        } finally {
            this.reviewAnchorResolver.discardPreparedState?.(comments);
        }
    }

    handleBaseSelected(base: string): Promise<RequestResult> {
        return this.request(async work => {
            if (this.reviewRegistry.getActiveMode() !== 'branch') return 'failed';
            this.rememberChoiceTargets(work);
            const shown = this.comparisonReview ?? this.reviewRegistry.getActiveReview();
            if (shown?.mode !== 'branch') return this.openMode('branch', {}, work, undefined, base);
            try {
                const review = await this.getOrCreateBranchReview(base, shown.targetBranch, work, shown.targetCommit);
                if (!work.current) return 'superseded';
                return await this.prepareAndApply(review, {}, work);
            } catch (error: unknown) {
                if (!work.current) return 'superseded';
                vscode.window.showErrorMessage(`Could not compare against ${base}: ${errorMessage(error)}`);
                return 'failed';
            }
        });
    }

    private async retryActiveReview(review: Review, work: Work): Promise<RequestResult> {
        if (review.mode === 'uncommitted') {
            const branch = await this.gitService.getCurrentBranch();
            if (!work.current) return 'superseded';
            if (branch !== review.branch) return this.openMode('uncommitted', {}, work, review.id);
        }
        return this.prepareAndApply(review, { ensureCommentsFile: false, persistSelection: false }, work);
    }

    refreshFiles(): Promise<RequestResult> {
        return this.request(async work => {
            const plan = this.changedFilesProvider.getDiffPlan();
            if (!plan) this.reviewRegistry.reloadFromDisk();
            if (plan?.kind === 'worktree') this.gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot);
            const active = this.reviewRegistry.getActiveReview();
            if (!plan && active) return this.retryActiveReview(active, work);
            if (active?.mode === 'uncommitted') return this.openMode('uncommitted', { quiet: Boolean(plan) }, work);
            if (active?.mode === 'branch') {
                return plan?.worktreeRoot === this.gitService.getSelectedWorktreeRoot()
                    ? await this.prepareAndApply(active, { showError: false }, work)
                    : await this.openMode('branch', { quiet: true }, work);
            }
            if (!this.comparisonReview) {
                this.changedFilesProvider.fireChange();
                vscode.window.showInformationMessage('No active review. Choose a review mode to create one.');
                return 'failed';
            }
            try {
                const prepared = await this.changedFilesProvider.prepareRefresh({ ...this.comparisonReview, reviewedFiles: [] }, work.signal);
                if (!work.current) return 'superseded';
                this.changedFilesProvider.applyPreparedState(prepared);
                return 'applied';
            } catch (error: unknown) {
                if (!work.current) return 'superseded';
                vscode.window.showErrorMessage(`Could not refresh comparison: ${errorMessage(error)}`);
                return 'failed';
            }
        });
    }

    handleRepositoryStateChanged(): void {
        this.refsNotice++;
        this.followNotices++;
        this.scheduler.wake(HEAD);
        this.scheduler.wake(CHECKOUT);
        // A running check is not restarted by newer notices (steady status
        // traffic would restart it forever); one more check follows it.
        if (this.refsCheckRunning) {
            this.refsCheckAgain = true;
            return;
        }
        // Debounced, but never postponed past REFS_CHECK_MAX_WAIT_MS: steady
        // status traffic must not keep a moved ref (or checkout) uncorrected.
        const now = Date.now();
        this.refsPendingSince ??= now;
        const delay = Math.max(0, Math.min(
            REFS_CHECK_DEBOUNCE_MS,
            this.refsPendingSince + REFS_CHECK_MAX_WAIT_MS - now
        ));
        // A coalesced follow keeps the oldest notice it stands for, so one that
        // was pending at a deletion is still recognised as such.
        this.refsPendingNotice ??= this.followNotices;
        const notice = this.refsPendingNotice;
        void this.scheduler.enqueue('refs', async work => {
            this.refsPendingSince = undefined;
            this.refsPendingNotice = undefined;
            this.refsCheckRunning = true;
            try {
                return await this.refreshMovedBranchReview(work, notice);
            } finally {
                this.refsCheckRunning = false;
                if (this.refsCheckAgain) {  // the scheduler refuses work after dispose
                    this.refsCheckAgain = false;
                    this.handleRepositoryStateChanged();
                }
            }
        }, { delay });
    }

    private async refreshMovedBranchReview(work: Work, notice: number): Promise<RequestResult> {
        const active = this.reviewRegistry.getActiveReview();
        const plan = this.changedFilesProvider.getDiffPlan();
        if (active?.mode === 'uncommitted' && plan?.kind === 'worktree' && plan.reviewId === active.id) {
            // Local checkout moves are handled by the checkout/HEAD follow paths.
            // Status notices can still verify the closed projections.
            const verificationNotice = this.refsNotice;
            const state = await this.gitService.checkoutState(plan.worktreeRoot, plan.branch, plan.headCommit);
            if (!this.ownsComparison(work, active, plan)) return 'superseded';
            // Seeing the shown branch there ends exclusions made for another.
            if (state === 'match') {
                this.expireExclusions(plan.worktreeRoot, plan.branch);
                if (this.interruptedCommentReloads.has(active.id)) {
                    return this.reloadStaleComments(active.id, this.storageService.getReviewRevision(active.id), work);
                }
                return this.verifyWorktreeProjections(active, plan, work, verificationNotice);
            }
            // Rebuild only on a confirmed move of a linked checkout.
            if (state !== 'moved' || this.gitService.isLocalWorktreeSelected()) return 'applied';
            return this.followWorktreeCheckout(work, active, plan.worktreeRoot, notice);
        }
        if (active?.mode !== 'branch' || plan?.kind !== 'branch' || plan.reviewId !== active.id) return 'applied';
        const moved = await this.branchRefsMoved(plan);
        if (!this.ownsComparison(work, active, plan)) return 'superseded';
        if (!moved) return 'applied';
        this.transitionCoordinator.markGitChanged();
        return this.prepareAndApply(active, { showError: false, persistSelection: false }, work);
    }

    private async matchesCheckout(plan: DiffPlan): Promise<boolean> {
        if (plan.kind === 'worktree') {
            return this.gitService.isCheckoutAt(plan.worktreeRoot, plan.branch, plan.headCommit);
        }
        const [baseCommit, targetCommit] = await Promise.all([
            this.gitService.verifyComparisonCommit(plan.baseBranch, plan.baseCommit, plan.worktreeRoot),
            this.gitService.verifyComparisonCommit(plan.targetBranch, plan.targetCommit, plan.worktreeRoot),
        ]);
        return baseCommit === plan.baseCommit && targetCommit === plan.targetCommit;
    }

    private async branchRefsMoved(plan: BranchDiffPlan): Promise<boolean> {
        // A deleted endpoint retains the last applied commit.
        const resolve = (ref: string, applied: string): Promise<string> => this.gitService.getCommitHash(ref).catch(() => applied);
        const [baseCommit, targetCommit] = await Promise.all([
            resolve(plan.baseBranch, plan.baseCommit), resolve(plan.targetBranch, plan.targetCommit),
        ]);
        return baseCommit !== plan.baseCommit || targetCommit !== plan.targetCommit;
    }

    /** Refresh views that show comment counts after a comment mutation. */
    refreshCommentUi(): void {
        if (this.scheduler.disposed) return;
        this.reviewCommentsProvider.refresh();
        this.fileDecorationProvider.refresh();
        this.changedFilesProvider.fireChange();
    }

    /** A saved document may change an uncommitted review's working tree. */
    handleDocumentSaved(document: vscode.TextDocument): void {
        if (this.scheduler.disposed) return;
        const selectedWorktreeRoot = this.gitService.getSelectedWorktreeRoot();
        const relevantSource = document.uri.scheme !== 'file'
            || relativePathInRoot(document.uri.fsPath, selectedWorktreeRoot);
        const active = this.reviewRegistry.getActiveReview();
        if (!relevantSource) {
            return;
        }
        const preparing = this.scheduler.owner?.targetReviewId;
        if (active?.mode === 'uncommitted' || (preparing && this.reviewRegistry.getReviewById(preparing)?.mode === 'uncommitted')) {
            this.transitionCoordinator.markWorktreeChanged(selectedWorktreeRoot);
        }
        if (active?.mode !== 'uncommitted') return;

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
        ++this.followNotices;
        const notice = this.savePendingNotices.get(selectedWorktreeRoot) ?? this.followNotices;
        this.savePendingNotices.set(selectedWorktreeRoot, notice);
        void this.scheduler.enqueue(`save:${selectedWorktreeRoot}`, async work => {
            this.savePendingNotices.delete(selectedWorktreeRoot);
            const current = this.reviewRegistry.getActiveReview();
            if (current?.mode !== 'uncommitted' || current.id !== active.id
                || this.gitService.getSelectedWorktreeRoot() !== selectedWorktreeRoot) return 'applied';
            return this.followWorktreeCheckout(work, current, selectedWorktreeRoot, notice);
        }, { delay: 500 });
    }

    /**
     * Refresh an uncommitted review for whatever its selected checkout has
     * now: the same review if the branch is unchanged, else that branch's
     * review (replacing the shared pointer only if it still names this one).
     */
    private async followWorktreeCheckout(
        work: Work,
        current: Review,
        selectedWorktreeRoot: string,
        notice: number
    ): Promise<RequestResult> {
        const branch = await this.gitService.getCurrentBranch();
        if (!work.current || this.gitService.getSelectedWorktreeRoot() !== selectedWorktreeRoot) return 'superseded';
        if (!branch) {
            // A confirmed detached HEAD: no named branch is checked out there.
            this.expireExclusions(selectedWorktreeRoot, undefined);
            return 'failed';
        }
        // Observing this branch ends exclusions made for others, whatever is
        // decided next.
        this.expireExclusions(selectedWorktreeRoot, branch);
        if (current.mode === 'uncommitted' && branch === current.branch) {
            return this.prepareAndApply(current, { ensureCommentsFile: false, showError: false, persistSelection: false }, work);
        }
        // The exclusion stops *recreating* a deleted review; a review another
        // window created since is adopted.
        this.reviewRegistry.reloadFromDisk();
        if (!this.reviewRegistry.findReviewByBranch(branch, 'uncommitted')
            && await this.excludedByDeletion(branch, selectedWorktreeRoot, notice)) {
            return 'superseded'; // deleted against this same checkout
        }
        if (!work.current) return 'superseded';
        const next = await this.getOrCreateUncommittedReview(branch, work);
        if (!work.current || this.gitService.getSelectedWorktreeRoot() !== selectedWorktreeRoot) return 'superseded';
        return this.prepareAndApply(next, { showError: false, replacePersistedId: current.id }, work);
    }

    /** Worktree validation must not change the selected checkout after a newer request. */
    selectWorktree(root: string): Promise<RequestResult> {
        return this.request(async work => {
            try {
                await this.gitService.selectWorktree(root, work.signal);
                if (!work.current) return 'superseded';
                return this.applySelectedWorktree(work);
            } catch (error: unknown) {
                if (!work.current) return 'superseded';
                vscode.window.showErrorMessage(`Could not select Git worktree: ${errorMessage(error)}`);
                return 'failed';
            }
        });
    }

    /** Whether a deletion still excludes `branch`'s review for this checkout. */
    private async excludedByDeletion(branch: string, root: string, notice: number): Promise<boolean> {
        this.expireExclusions(root, branch);
        const entry = this.deletedComparisons.get(comparisonIdentity(branch));
        if (!entry || entry.root !== root) return false;
        let head: string;
        try {
            head = await this.gitService.getCommitHash('HEAD', root);
        } catch {
            return true; // unknown: keep honouring the deletion
        }
        if (!entry.resolved) {
            // Not yet known what was checked out at deletion. A follow that
            // was pending then sees that checkout: it pins the premise. A
            // newer one may be a new checkout, which must not be suppressed.
            if (notice > entry.notice) return false;
            entry.head = head;
            entry.resolved = true;
            return true;
        }
        if (entry.head === head) return true;
        this.deletedComparisons.delete(comparisonIdentity(branch)); // HEAD moved: a new premise
        return false;
    }

    /** `root` was observed on `branch`: exclusions made against another branch there end. */
    private expireExclusions(root: string, branch: string | undefined): void {
        for (const [key, entry] of this.deletedComparisons) {
            if (entry.root === root && entry.branch !== branch) this.deletedComparisons.delete(key);
        }
    }

    handleWorktreeSelectionChanged(): Promise<RefreshResult> {
        this.deletedComparisons.clear(); // another checkout is a new premise
        if (this.scheduler.disposed) return Promise.resolve('superseded');
        const root = this.gitService.getSelectedWorktreeRoot();
        const intent = this.scheduler.request?.intent;
        if (intent?.kind === 'saved-worktree' && intent.root !== root) this.scheduler.revokeRequest();
        this.transitionCoordinator.markWorktreeChanged(root);
        return this.scheduler.enqueue(WORKTREE_SELECTION, work => this.applySelectedWorktree(work));
    }

    private async applySelectedWorktree(work: Work): Promise<RequestResult> {
        const plan = this.changedFilesProvider.getDiffPlan();
        const root = this.gitService.getSelectedWorktreeRoot();
        if (plan?.worktreeRoot === root) return 'applied';
        const result = this.reviewRegistry.getActiveReview()
            ? await this.openMode(this.reviewRegistry.getActiveMode(), { quiet: true }, work)
            : await this.clearReviewUi(work);
        if (result === 'failed' && work.current && this.gitService.getSelectedWorktreeRoot() === root) {
            await this.clearReviewUi(work);
        }
        if (work.current) {
            this.branchSelectorProvider.refresh();
            this.fileDecorationProvider.refresh();
        }
        return result;
    }

    handleCheckoutChanged({ branch }: GitCheckoutChange): void {
        if (this.scheduler.disposed || !this.gitService.isLocalWorktreeSelected()) return;
        this.deletedComparisons.clear(); // a new checkout is a new premise
        const root = this.gitService.getSelectedWorktreeRoot();
        this.transitionCoordinator.markGitChanged();
        this.gitFileContentProvider.refreshAllWorkingTree(root);
        const request = this.scheduler.request;
        const ownerIntent = this.scheduler.owner?.intent;
        const pending = this.scheduler.refreshIntent(CHECKOUT);
        const intent = ownerIntent?.kind === 'mode' ? ownerIntent
            : pending?.kind === 'checkout' ? pending.inherited : undefined;
        const ownCheckout = ownerIntent?.kind === 'saved-worktree' && branch && ownerIntent.switchingTo === branch;
        if (request && ownerIntent?.kind === 'saved-branch') {
            // A pinned branch comparison is not retargeted by a checkout, but
            // if the pick does not commit, the review shown before it must
            // still follow the checkout: queue the reconciliation behind it
            // (a committed pick discards it).
            void this.handleHeadChanged();
        }
        this.scheduler.invalidateRefresh({ requeue: ownerIntent?.kind !== 'mode' });
        if (request && ownerIntent?.kind === 'mode' && branch) {
            void this.requestMode(ownerIntent.mode, ownerIntent.options);
            return;
        }
        if (request && (ownerIntent?.kind === 'mode'
            || (ownerIntent?.kind === 'saved-worktree' && !ownCheckout))) this.scheduler.revokeRequest();
        // Carry first-use ownership before the branch lookup yields to another checkout.
        const checkout: CheckoutIntent = { kind: 'checkout', inherited: intent, excluded: new Set() };
        void this.scheduler.enqueue(CHECKOUT, async work => {
            if (this.gitService.getSelectedWorktreeRoot() !== root) return 'superseded';
            let currentBranch: string | undefined;
            try {
                currentBranch = await this.gitService.getCurrentBranch();
            } catch {
                return 'wait';
            }
            if (!work.current || this.gitService.getSelectedWorktreeRoot() !== root) return 'superseded';
            // A non-mode request may have finished while this checkout waited.
            // Re-read the active review instead of replaying its old mode or clearing a new plan.
            const active = this.reviewRegistry.getActiveReview();
            const mode = intent?.mode ?? active?.mode;
            if (currentBranch && mode) {
                const options = intent?.options ?? { quiet: true };
                // An automatic follow records its review only if the shared
                // pointer still names the one this window showed; another
                // window's newer choice stays.
                const explicit = intent?.kind === 'mode' && !intent.options.quiet;
                return this.openMode(mode, options, work, explicit ? undefined : active?.id);
            }
            if (!active || active.mode === 'uncommitted') {
                if (!currentBranch && active) void vscode.window.showWarningMessage(
                    'Offline Review: uncommitted reviews are unavailable while HEAD is detached. '
                        + 'Check out a branch to continue.'
                );
                return this.clearReviewUi(work);
            }
            return 'applied';
        }, { intent: checkout });
    }

    /**
     * Whether the applied plan already reflects the checkout: for an
     * uncommitted review the same HEAD is not enough (a reset away and back
     * discards edits), so the changed files are rescanned too.
     */
    private async planShowsCurrentHead(active: Review, plan: DiffPlan | undefined, work: Work): Promise<boolean> {
        try {
            if (plan?.kind === 'worktree') {
                // Cheap check first: a moved HEAD needs a rebuild anyway, and
                // the rebuild scans the files once.
                if (!await this.gitService.isCheckoutAt(plan.worktreeRoot, plan.branch, plan.headCommit)) return false;
                if (!work.current) return false; // start no new scan after revocation
                const prepared = this.changedFilesProvider.getPreparedState();
                if (prepared?.plan === plan) {
                    return await this.worktreeFilesUnchanged(active, plan, prepared.files, work, { trustCheckoutOnScanFailure: false });
                }
            }
            if (plan?.kind === 'branch') {
                return await this.gitService.getCommitHash(plan.targetBranch) === plan.targetCommit;
            }
        } catch {
            // Unknown checkout: refresh to be safe.
        }
        return false;
    }

    handleHeadChanged(): Promise<RefreshResult> {
        if (!this.scheduler.disposed && this.gitService.isLocalWorktreeSelected()) {
            this.transitionCoordinator.markGitChanged();
        }
        return this.scheduler.enqueue(HEAD, work => this.refreshHead(work));
    }

    private async refreshHead(work: Work): Promise<RefreshResult> {
        if (!this.gitService.isLocalWorktreeSelected()) return 'applied';
        const active = this.reviewRegistry.getActiveReview();
        if (!active) return 'applied';
        const plan = this.changedFilesProvider.getDiffPlan();
        let detached: boolean;
        try {
            detached = active.mode === 'uncommitted' && !await this.gitService.getCurrentBranch();
        } catch {
            return 'wait'; // retry only when Git signals another repository event
        }
        if (!this.ownsComparison(work, active, plan)) return 'superseded';
        if (detached) return this.clearReviewUi(work);
        const unchanged = await this.planShowsCurrentHead(active, plan, work);
        if (!this.ownsComparison(work, active, plan)) return 'superseded';
        if (plan?.kind === 'worktree') this.gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot, plan.planId);
        if (!unchanged) return this.prepareAndApply(active, { persistSelection: false }, work);
        return plan?.kind === 'worktree' ? this.verifyWorktreeProjections(active, plan, work) : 'applied';
    }

    private async verifyWorktreeProjections(active: Review, plan: WorktreeDiffPlan, work: Work, notice = this.refsNotice): Promise<RequestResult> {
        const prepared = this.changedFilesProvider.getPreparedState();
        if (prepared?.plan !== plan || !this.reviewAnchorResolver.getAppliedState?.(plan)) return 'applied';
        while (this.ownsComparison(work, active, plan)) {
            const inputs = this.transitionCoordinator.captureInputs(active.id, plan.worktreeRoot);
            const applied = await this.reloadCommentsInPlace(active, plan, prepared.files, inputs, work, true, notice);
            if (applied === 'checkout-moved' || applied === 'checkout-unknown') return 'superseded';
            if (applied) return 'applied';
            if (work.current) await work.delay(COMMENTS_RETRY_MS);
        }
        return 'superseded';
    }
}

function reviewIdentity(review: Review): string {
    return review.mode === 'branch' ? comparisonIdentity(review.targetBranch, review.baseBranch) : comparisonIdentity(review.branch);
}

function comparisonIdentity(target: string, base?: string): string {
    return JSON.stringify([target, base]);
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
