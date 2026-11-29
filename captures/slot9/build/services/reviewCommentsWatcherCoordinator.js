"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReviewCommentsWatcherCoordinator = void 0;
/** Debounces external comment-file events; ignores this process's own writes. */
class ReviewCommentsWatcherCoordinator {
    constructor(storageService, refresh, options = {}) {
        this.storageService = storageService;
        this.refresh = refresh;
        this.timers = new Map();
        this.debounceMs = options.debounceMs ?? 400;
    }
    notify(reviewId, fsPath) {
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
            // Always report: a local mutation since the event updates only what
            // it touched. The receiver decides when a reload may run.
            this.refresh(reviewId);
        }, this.debounceMs));
    }
    dispose() {
        for (const timer of this.timers.values()) {
            clearTimeout(timer);
        }
        this.timers.clear();
    }
}
exports.ReviewCommentsWatcherCoordinator = ReviewCommentsWatcherCoordinator;
