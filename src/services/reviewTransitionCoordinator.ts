import { StorageService } from '../storage/storageService';

export interface ReviewInputSnapshot {
    readonly reviewId: string;
    readonly commentsRevision: number;
    readonly gitRevision: number;
    readonly worktreeRoot?: string;
    readonly worktreeRevision?: number;
}

export type StablePreparationResult<T> =
    | {
        readonly status: 'prepared';
        readonly value: T;
        readonly snapshot: ReviewInputSnapshot;
        readonly attempts: number;
    }
    | { readonly status: 'superseded'; readonly attempts: number }
    | { readonly status: 'retry'; readonly attempts: number };

interface StablePreparationOptions<T> {
    readonly isCurrent: () => boolean;
    readonly reviewId: string;
    readonly worktreeRoot?: string;
    readonly prepare: () => Promise<T>;
    readonly maxAttempts?: number;
}

/**
 * Checks that a preparation still owns its inputs and its right to publish.
 */
export class ReviewTransitionCoordinator {
    private readonly worktreeRevisions = new Map<string, number>();
    private gitRevision = 0;

    constructor(private readonly storageService: StorageService) {}

    markGitChanged(): void {
        this.gitRevision++;
    }

    markWorktreeChanged(worktreeRoot: string): void {
        this.worktreeRevisions.set(
            worktreeRoot,
            (this.worktreeRevisions.get(worktreeRoot) ?? 0) + 1
        );
    }

    captureInputs(reviewId: string, worktreeRoot?: string): ReviewInputSnapshot {
        return {
            reviewId,
            commentsRevision: this.storageService.getReviewRevision(reviewId),
            gitRevision: this.gitRevision,
            worktreeRoot,
            worktreeRevision: worktreeRoot === undefined
                ? undefined
                : this.worktreeRevisions.get(worktreeRoot) ?? 0,
        };
    }

    inputsAreCurrent(snapshot: ReviewInputSnapshot): boolean {
        return snapshot.commentsRevision
                === this.storageService.getReviewRevision(snapshot.reviewId)
            && snapshot.gitRevision === this.gitRevision
            && (snapshot.worktreeRoot === undefined
                || snapshot.worktreeRevision
                    === (this.worktreeRevisions.get(snapshot.worktreeRoot) ?? 0));
    }

    async prepareStable<T>(
        options: StablePreparationOptions<T>
    ): Promise<StablePreparationResult<T>> {
        const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
        for (let attempts = 1; attempts <= maxAttempts; attempts++) {
            if (!options.isCurrent()) {
                return { status: 'superseded', attempts: attempts - 1 };
            }
            const snapshot = this.captureInputs(
                options.reviewId,
                options.worktreeRoot
            );
            let value: T;
            try {
                value = await options.prepare();
            } catch (error: unknown) {
                if (!options.isCurrent()) return { status: 'superseded', attempts };
                if (this.inputsAreCurrent(snapshot)) throw error;
                continue;
            }
            if (!options.isCurrent()) {
                return { status: 'superseded', attempts };
            }
            if (this.inputsAreCurrent(snapshot)) {
                return {
                    status: 'prepared',
                    value,
                    snapshot,
                    attempts,
                };
            }
        }
        return { status: 'retry', attempts: maxAttempts };
    }
}
