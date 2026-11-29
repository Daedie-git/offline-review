import { StorageService } from '../storage/storageService';

export interface ReviewCommentsWatcherOptions {
    readonly debounceMs?: number;
    /**
     * The review transition generation. A transition that begins after an
     * external change was noticed reads the new bytes itself, and may be a
     * user's switch to another review, which a background reload must not
     * supersede.
     */
    readonly currentGeneration?: () => number;
}

/** Debounces external comment-file events; ignores this process's own writes. */
export class ReviewCommentsWatcherCoordinator {
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly debounceMs: number;
    private readonly currentGeneration: () => number;

    constructor(
        private readonly storageService: StorageService,
        private readonly refresh: (reviewId: string) => void,
        options: ReviewCommentsWatcherOptions = {}
    ) {
        this.debounceMs = options.debounceMs ?? 400;
        this.currentGeneration = options.currentGeneration ?? (() => 0);
    }

    notify(reviewId: string, fsPath: string): void {
        if (this.storageService.isOwnWrite(fsPath)) {
            return;
        }
        // Mark the bucket dirty before the debounce, so an in-flight transition
        // preparation cannot publish state read before the external change.
        this.storageService.markExternalChange(reviewId);
        const noticedGeneration = this.currentGeneration();
        const previous = this.timers.get(fsPath);
        if (previous) {
            clearTimeout(previous);
        }
        this.timers.set(fsPath, setTimeout(() => {
            this.timers.delete(fsPath);
            // A local mutation since the event updates only what it touched, so
            // reload unless a newer transition has already read the change.
            if (this.currentGeneration() === noticedGeneration) {
                this.refresh(reviewId);
            }
        }, this.debounceMs));
    }

    dispose(): void {
        for (const timer of this.timers.values()) {
            clearTimeout(timer);
        }
        this.timers.clear();
    }
}
