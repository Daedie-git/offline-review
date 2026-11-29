import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
    BranchReview,
    getReviewSourceTarget,
    Review,
    ReviewRegistryData,
    ReviewMode,
    ReviewSourceTarget,
    UncommittedReview,
} from '../types';
import { GitService } from '../git/gitService';
import { withFileLock, withFileLocks } from '../util/fileLock';
import { isMissing, isRecord, isUuid } from '../util/guards';
import { writeFileAtomic } from '../util/atomicWrite';

const EMPTY_REGISTRY = (): ReviewRegistryData => ({
    version: 2,
    reviews: [],
    activeMode: 'branch',
});

export class ReviewRegistry {
    private registry: ReviewRegistryData = EMPTY_REGISTRY();
    /** The persisted active pointer is a startup default, not another window's authority. */
    private activeReviewId: string | undefined;
    private readonly storageDir: string;
    private readonly reviewsDir: string;
    private readonly registryExistedAtLoad: boolean;
    /** Any registry change (create, select, clear) ends first use. */
    private registryChangedThisSession = false;
    private readonly registryPath: string;
    private readonly pendingReviewCreations = new Map<string, Promise<Review>>();
    /** Destructive operations invalidate older in-flight review creations. */
    private creationEpoch = 0;

    private readonly _onDidChange = new vscode.EventEmitter<void>();
    readonly onDidChange = this._onDidChange.event;

    constructor(
        private readonly gitService: GitService,
        workspaceRoot: string
    ) {
        this.storageDir = path.join(workspaceRoot, '.vscode', 'offline-reviews');
        this.reviewsDir = path.join(this.storageDir, 'reviews');
        this.registryPath = path.join(this.storageDir, 'registry.json');
        this.registryExistedAtLoad = fs.existsSync(this.registryPath);
        this.loadRegistry();
        this.activeReviewId = this.registry.activeReviewId;
    }

    private loadRegistry(strict = false): void {
        try {
            const parsed: unknown = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
            if (!isCurrentRegistry(parsed)) {
                throw new Error('Unsupported Offline Review registry format');
            }
            this.registry = parsed;
        } catch (error: unknown) {
            if (strict && !isMissing(error)) {
                throw new Error('Review registry is malformed or unreadable; refusing to overwrite it');
            }
            // Unsupported or malformed registries are ignored. This release
            // accepts only the canonical v2 format.
            this.registry = EMPTY_REGISTRY();
        }
    }

    private mutateRegistry<T>(mutation: () => T): T {
        fs.mkdirSync(this.storageDir, { recursive: true });
        let persisted = false;
        let refreshed = false;
        const previousActive = this.activeReviewId;
        try {
            return withFileLock(path.join(this.storageDir, '.registry.lock'), () => {
                const previous = this.registry;
                this.loadRegistry(true);
                const before = JSON.stringify(this.registry);
                refreshed = JSON.stringify(previous.reviews) !== JSON.stringify(this.registry.reviews);
                try {
                    const value = mutation();
                    if (before !== JSON.stringify(this.registry)) {
                        this.saveRegistry();
                        persisted = true;
                    }
                    return value;
                } catch (error) {
                    // Roll back only the attempted mutation, not the registry
                    // contents just read from disk under the lock.
                    this.registry = JSON.parse(before) as ReviewRegistryData;
                    this.activeReviewId = previousActive;
                    throw error;
                }
            });
        } finally {
            const localChange = persisted || previousActive !== this.activeReviewId;
            if (localChange) this.registryChangedThisSession = true;
            if (localChange || refreshed) this._onDidChange.fire();
        }
    }

    /** Read membership strictly while holding registry → review through publication. */
    withReviewBucket<T>(reviewId: string, action: (review: Review) => T): T {
        return this.mutateRegistry(() => {
            const review = this.getReviewById(reviewId);
            if (!review) throw new Error(`Offline Review ${reviewId} no longer exists`);
            return this.lockReviewBuckets([review], () => action(review));
        });
    }

    /** The caller holds the registry lock. Keep the lock outside the directory being deleted. */
    private lockReviewBuckets<T>(reviews: readonly Review[], action: () => T): T {
        if (reviews.length === 0) return action();
        fs.mkdirSync(this.reviewsDir, { recursive: true });
        const paths = reviews.map(review => {
            this.getReviewDir(review); // Validate the UUID before building the lock path.
            return path.join(this.reviewsDir, `.${review.id.toLowerCase()}.lock`);
        });
        return withFileLocks([...new Set(paths)].sort(), action);
    }

    private saveRegistry(): void {
        fs.mkdirSync(this.storageDir, { recursive: true });
        writeFileAtomic(this.registryPath, JSON.stringify(this.registry, null, 2), { mode: 0o600 });
    }

    async createBranchReview(
        baseBranch: string,
        targetBranch: string,
        activate: boolean = true,
        signal?: AbortSignal
    ): Promise<BranchReview> {
        const review = await this.createReviewInternal(baseBranch, targetBranch, 'branch', activate, signal);
        if (review.mode !== 'branch') {
            throw new Error('Internal review mode mismatch');
        }
        return review;
    }

    /** Register an inactive comparison using commits already resolved by the caller. */
    createBranchReviewFromCommits(baseBranch: string, targetBranch: string, sourceCommit: string, targetCommit: string): BranchReview {
        return this.mutateRegistry(() => {
            const existing = this.findReviewByIdentity(baseBranch, targetBranch, 'branch');
            if (existing?.mode === 'branch') return existing;
            const review: BranchReview = {
                id: crypto.randomUUID(), mode: 'branch', baseBranch, targetBranch,
                sourceCommit, targetCommit, createdAt: new Date().toISOString(),
            };
            this.registry.reviews.push(review);
            return review;
        });
    }

    async createUncommittedReview(
        branch: string,
        activate: boolean = true,
        signal?: AbortSignal
    ): Promise<UncommittedReview> {
        const review = await this.createReviewInternal(branch, branch, 'uncommitted', activate, signal);
        if (review.mode !== 'uncommitted') {
            throw new Error('Internal review mode mismatch');
        }
        return review;
    }

    async createReview(
        sourceBranch: string,
        targetBranch: string,
        mode: 'branch'
    ): Promise<BranchReview>;
    async createReview(
        sourceBranch: string,
        targetBranch: string,
        mode: 'uncommitted'
    ): Promise<UncommittedReview>;
    async createReview(
        sourceBranch: string,
        targetBranch: string,
        mode: ReviewMode
    ): Promise<Review> {
        return this.createReviewInternal(sourceBranch, targetBranch, mode, true);
    }

    private async createReviewInternal(
        sourceBranch: string,
        targetBranch: string,
        mode: ReviewMode,
        activate: boolean,
        signal?: AbortSignal
    ): Promise<Review> {
        signal?.throwIfAborted();
        if (!sourceBranch || !targetBranch) {
            throw new Error('Review branches must not be empty');
        }
        if (mode === 'uncommitted' && sourceBranch !== targetBranch) {
            throw new Error('An uncommitted review must use one branch');
        }

        this.loadRegistry(true);
        const existing = this.findReviewByIdentity(sourceBranch, targetBranch, mode);
        if (existing) {
            if (activate) {
                this.setActiveReview(existing.id);
            }
            return existing;
        }

        // A new request must not wait for a revoked request's Git lookup.
        // Independent preparations still deduplicate under the registry lock.
        if (signal) {
            const review = await this.resolveAndStoreReview(sourceBranch, targetBranch, mode, this.creationEpoch, signal);
            signal.throwIfAborted();
            if (activate) this.setActiveReview(review.id);
            return review;
        }

        const identity = JSON.stringify([mode, sourceBranch, targetBranch]);
        let creation = this.pendingReviewCreations.get(identity);
        if (!creation) {
            creation = this.resolveAndStoreReview(
                sourceBranch,
                targetBranch,
                mode,
                this.creationEpoch
            );
            this.pendingReviewCreations.set(identity, creation);
        }

        let review: Review;
        try {
            review = await creation;
        } finally {
            if (this.pendingReviewCreations.get(identity) === creation) {
                this.pendingReviewCreations.delete(identity);
            }
        }

        if (activate) {
            this.setActiveReview(review.id);
        }
        return review;
    }

    private async resolveAndStoreReview(
        sourceBranch: string,
        targetBranch: string,
        mode: ReviewMode,
        creationEpoch: number,
        signal?: AbortSignal
    ): Promise<Review> {
        let review: Review;
        if (mode === 'branch') {
            const [sourceCommit, targetCommit] = await Promise.all([
                this.gitService.getCommitHash(sourceBranch),
                this.gitService.getCommitHash(targetBranch),
            ]);
            review = {
                id: crypto.randomUUID(),
                mode: 'branch',
                baseBranch: sourceBranch,
                targetBranch,
                sourceCommit: sourceCommit.trim(),
                targetCommit: targetCommit.trim(),
                createdAt: new Date().toISOString(),
            };
        } else {
            const snapshotCommit = (await this.gitService.getCommitHash(targetBranch)).trim();
            review = {
                id: crypto.randomUUID(),
                mode: 'uncommitted',
                branch: targetBranch,
                sourceCommit: snapshotCommit,
                targetCommit: snapshotCommit,
                createdAt: new Date().toISOString(),
            };
        }

        signal?.throwIfAborted();
        if (creationEpoch !== this.creationEpoch) {
            throw new Error('Review creation was superseded by a clear operation');
        }

        return this.mutateRegistry(() => {
            const existing = this.findReviewByIdentity(sourceBranch, targetBranch, mode);
            if (existing) {
                return existing;
            }
            this.registry.reviews.push(review);
            return review;
        });
    }

    private findReviewByIdentity(
        sourceBranch: string,
        targetBranch: string,
        mode: ReviewMode
    ): Review | undefined {
        return this.registry.reviews.find(review => mode === 'branch'
            ? review.mode === 'branch'
                && review.baseBranch === sourceBranch
                && review.targetBranch === targetBranch
            : review.mode === 'uncommitted' && review.branch === targetBranch
        );
    }

    getPreferredBaseBranch(): string | undefined {
        return this.registry.preferredBaseBranch;
    }

    setPreferredBaseBranch(branch: string): void {
        if (!branch) {
            return;
        }
        this.mutateRegistry(() => { this.registry.preferredBaseBranch = branch; });
    }

    getActiveMode(): ReviewMode {
        return this.getActiveReview()?.mode ?? this.registry.activeMode;
    }

    setActiveMode(mode: ReviewMode): void {
        this.mutateRegistry(() => { this.registry.activeMode = mode; });
    }

    getReviewMode(review: Review): ReviewMode {
        return review.mode;
    }

    isUncommittedReview(review?: Review): review is UncommittedReview {
        return review?.mode === 'uncommitted';
    }

    getReviewSourceTarget(review: Review): ReviewSourceTarget {
        return getReviewSourceTarget(review);
    }

    updateBranchReviewFallbackCommits(
        reviewId: string,
        sourceCommit: string,
        targetCommit: string
    ): boolean {
        return this.mutateRegistry(() => {
            const review = this.getReviewById(reviewId);
            if (review?.mode !== 'branch') {
                return false;
            }
            const normalizedSource = sourceCommit.trim();
            const normalizedTarget = targetCommit.trim();
            if (review.sourceCommit === normalizedSource && review.targetCommit === normalizedTarget) {
                return false;
            }
            review.sourceCommit = normalizedSource;
            review.targetCommit = normalizedTarget;
            return true;
        });
    }

    private invalidatePendingCreations(): void {
        this.creationEpoch++;
        this.pendingReviewCreations.clear();
    }

    deleteReview(id: string): void {
        if (this.activeReviewId === id) {
            this.invalidatePendingCreations();
        }
        this.mutateRegistry(() => {
            if (this.activeReviewId === id) {
                this.activeReviewId = undefined;
            }
            const review = this.getReviewById(id);
            if (!review) {
                return;
            }
            this.lockReviewBuckets([review], () => fs.rmSync(this.getReviewDir(review), { recursive: true, force: true }));
            this.registry.reviews = this.registry.reviews.filter(candidate => candidate.id !== id);
            if (this.registry.activeReviewId === id) {
                this.registry.activeReviewId = undefined;
            }
        });
    }

    clearActiveReview(): boolean {
        const active = this.getActiveReview();
        if (!active) {
            return false;
        }
        this.deleteReview(active.id);
        return true;
    }

    clearAllReviews(confirmedIds?: ReadonlySet<string>): void {
        this.mutateRegistry(() => {
            const remove = (id: string): boolean => !confirmedIds || confirmedIds.has(id);
            const deleting = this.registry.reviews.filter(review => remove(review.id));
            this.lockReviewBuckets(deleting, () => {
                this.invalidatePendingCreations();
                for (const review of deleting) fs.rmSync(this.getReviewDir(review), { recursive: true, force: true });
                this.registry.reviews = this.registry.reviews.filter(review => !remove(review.id));
            });
            if (this.registry.activeReviewId && remove(this.registry.activeReviewId)) this.registry.activeReviewId = undefined;
            if (this.activeReviewId && remove(this.activeReviewId)) this.activeReviewId = undefined;
        });
    }

    /** Select locally; a background follow may only replace its own persisted selection. */
    setActiveReview(id: string, replacePersistedId?: string): boolean {
        return this.mutateRegistry(() => {
            const review = this.getReviewById(id);
            if (!review) {
                return false;
            }
            this.activeReviewId = review.id;
            if (replacePersistedId === undefined || this.registry.activeReviewId === replacePersistedId) {
                this.registry.activeReviewId = review.id;
                this.registry.activeMode = review.mode;
                if (review.mode === 'branch') {
                    this.registry.preferredBaseBranch = review.baseBranch;
                }
            }
            return true;
        });
    }

    /**
     * Re-read the saved reviews another window may have changed. This
     * window's active review pointer is kept; if that review was deleted,
     * getActiveReview() returns undefined from now on. An unreadable or
     * malformed registry keeps the last valid one rather than looking like
     * every review was deleted.
     */
    reloadFromDisk(): void {
        const previous = this.registry;
        const before = JSON.stringify(previous.reviews);
        try {
            // Read directly: existsSync() reports false for an access error
            // too, which must not look like every review was deleted.
            const parsed: unknown = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
            if (!isCurrentRegistry(parsed)) {
                return;
            }
            this.registry = parsed;
        } catch (error: unknown) {
            if (isMissing(error)) {
                this.registry = EMPTY_REGISTRY();
            } else {
                this.registry = previous;
                return;
            }
        }
        if (JSON.stringify(this.registry.reviews) !== before) {
            this._onDidChange.fire();
        }
    }

    /** No registry existed when the workspace opened and no review was made since. */
    isFirstUse(): boolean {
        return !this.registryExistedAtLoad
            && !this.registryChangedThisSession
            && this.listReviews().length === 0;
    }

    getActiveReview(): Review | undefined {
        return this.activeReviewId
            ? this.getReviewById(this.activeReviewId)
            : undefined;
    }

    /** Clear only the active pointer; saved reviews and comments remain intact. */
    /**
     * Forget this window's active review without persisting it, for when the
     * registry cannot be written. The saved startup review stays as it was.
     */
    deactivateLocally(): void {
        if (this.activeReviewId !== undefined) {
            this.activeReviewId = undefined;
            this._onDidChange.fire();
        }
    }

    deactivateReview(): boolean {
        const id = this.activeReviewId;
        this.mutateRegistry(() => {
            this.activeReviewId = undefined;
            if (id === undefined || this.registry.activeReviewId !== id) {
                return false;
            }
            this.registry.activeReviewId = undefined;
            return true;
        });
        return id !== undefined;
    }

    listReviews(): Review[] {
        return [...this.registry.reviews];
    }

    getReviewById(id: string): Review | undefined {
        return this.registry.reviews.find(review => review.id === id);
    }

    findReviewByBranch(branch: string, mode?: ReviewMode): Review | undefined {
        return this.registry.reviews.find(review => {
            if (mode && review.mode !== mode) {
                return false;
            }
            return review.mode === 'uncommitted'
                ? review.branch === branch
                : review.baseBranch === branch || review.targetBranch === branch;
        });
    }

    getReviewDir(review: Review): string {
        if (!isUuid(review.id)) {
            throw new Error(`Invalid review id: ${review.id}`);
        }
        return path.join(this.reviewsDir, review.id.toLowerCase());
    }

    getCommentsFilePath(review: Review): string {
        return path.join(this.getReviewDir(review), 'comments.json');
    }

    getReviewedFiles(): string[] {
        return [...(this.getActiveReview()?.reviewedFiles ?? [])];
    }

    setReviewedFiles(files: string[]): void {
        // Capture the UI's owner before reloading another window's active pointer.
        const id = this.activeReviewId;
        this.mutateRegistry(() => {
            const review = id ? this.getReviewById(id) : undefined;
            if (review) {
                review.reviewedFiles = [...files];
            }
        });
    }

    dispose(): void {
        this._onDidChange.dispose();
    }
}

function isCurrentRegistry(value: unknown): value is ReviewRegistryData {
    if (!isRecord(value)
        || value.version !== 2
        || !Array.isArray(value.reviews)
        || !value.reviews.every(isCurrentReview)
        || (value.activeMode !== 'branch' && value.activeMode !== 'uncommitted')
        || (value.activeReviewId !== undefined && typeof value.activeReviewId !== 'string')
        || (value.preferredBaseBranch !== undefined
            && typeof value.preferredBaseBranch !== 'string')) {
        return false;
    }

    const ids = new Set(value.reviews.map(review => review.id));
    return ids.size === value.reviews.length
        && (value.activeReviewId === undefined || ids.has(value.activeReviewId));
}

function isCurrentReview(value: unknown): value is Review {
    if (!isRecord(value)
        || typeof value.id !== 'string'
        || !isUuid(value.id)
        || typeof value.sourceCommit !== 'string'
        || typeof value.targetCommit !== 'string'
        || typeof value.createdAt !== 'string'
        || (value.reviewedFiles !== undefined
            && (!Array.isArray(value.reviewedFiles)
                || !value.reviewedFiles.every(file => typeof file === 'string')))) {
        return false;
    }

    return value.mode === 'branch'
        ? isNonEmptyString(value.baseBranch) && isNonEmptyString(value.targetBranch)
        : value.mode === 'uncommitted' && isNonEmptyString(value.branch);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

