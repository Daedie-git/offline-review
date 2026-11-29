import { StorageService } from '../storage/storageService';

/** Debounces external comment-file events; ignores this process's own writes. */
export class ReviewCommentsWatcherCoordinator {
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(
        private readonly storageService: StorageService,
        private readonly refresh: (reviewId: string) => void,
        private readonly debounceMs: number = 400
    ) {}

    notify(reviewId: string, fsPath: string): void {
        if (this.storageService.isOwnWrite(fsPath)) {
            return;
        }
        // Mark the bucket dirty before the debounce, so an in-flight transition
        // preparation cannot publish state read before the external change.
        this.storageService.markExternalChange(reviewId);
        const previous = this.timers.get(fsPath);
        if (previous) {
            clearTimeout(previous);
        }
        this.timers.set(fsPath, setTimeout(() => {
            this.timers.delete(fsPath);
            // Always reload: a local mutation since the event updates only what
            // it touched, not the external change that started the timer.
            this.refresh(reviewId);
        }, this.debounceMs));
    }

    dispose(): void {
        for (const timer of this.timers.values()) {
            clearTimeout(timer);
        }
        this.timers.clear();
    }
}
