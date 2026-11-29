"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReviewRegistry = void 0;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const types_1 = require("../types");
const fileLock_1 = require("../util/fileLock");
const guards_1 = require("../util/guards");
const atomicWrite_1 = require("../util/atomicWrite");
const EMPTY_REGISTRY = () => ({
    version: 2,
    reviews: [],
    activeMode: 'branch',
});
class ReviewRegistry {
    constructor(gitService, workspaceRoot) {
        this.gitService = gitService;
        this.registry = EMPTY_REGISTRY();
        /** Any registry change (create, select, clear) ends first use. */
        this.registryChangedThisSession = false;
        this.pendingReviewCreations = new Map();
        /** Destructive operations invalidate older in-flight review creations. */
        this.creationEpoch = 0;
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChange = this._onDidChange.event;
        this.storageDir = path.join(workspaceRoot, '.vscode', 'offline-reviews');
        this.reviewsDir = path.join(this.storageDir, 'reviews');
        this.registryPath = path.join(this.storageDir, 'registry.json');
        this.registryExistedAtLoad = fs.existsSync(this.registryPath);
        this.loadRegistry();
        this.activeReviewId = this.registry.activeReviewId;
    }
    loadRegistry(strict = false) {
        if (!fs.existsSync(this.registryPath)) {
            this.registry = EMPTY_REGISTRY();
            return;
        }
        try {
            const parsed = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
            if (!isCurrentRegistry(parsed)) {
                throw new Error('Unsupported Offline Review registry format');
            }
            this.registry = parsed;
        }
        catch {
            if (strict) {
                throw new Error('Review registry is malformed or unreadable; refusing to overwrite it');
            }
            // Unsupported or malformed registries are ignored. This release
            // accepts only the canonical v2 format.
            this.registry = EMPTY_REGISTRY();
        }
    }
    mutateRegistry(mutation) {
        fs.mkdirSync(this.storageDir, { recursive: true });
        let changed = false;
        const previousActive = this.activeReviewId;
        const result = (0, fileLock_1.withFileLock)(path.join(this.storageDir, '.registry.lock'), () => {
            const previous = this.registry;
            try {
                this.loadRegistry(true);
                const before = JSON.stringify(this.registry);
                const value = mutation();
                changed = before !== JSON.stringify(this.registry);
                if (changed) {
                    this.saveRegistry();
                }
                return value;
            }
            catch (error) {
                this.registry = previous;
                this.activeReviewId = previousActive;
                throw error;
            }
        });
        if (changed || previousActive !== this.activeReviewId) {
            this.registryChangedThisSession = true;
            this._onDidChange.fire();
        }
        return result;
    }
    saveRegistry() {
        fs.mkdirSync(this.storageDir, { recursive: true });
        (0, atomicWrite_1.writeFileAtomic)(this.registryPath, JSON.stringify(this.registry, null, 2), { mode: 0o600 });
    }
    async createBranchReview(baseBranch, targetBranch, activate = true) {
        const review = await this.createReviewInternal(baseBranch, targetBranch, 'branch', activate);
        if (review.mode !== 'branch') {
            throw new Error('Internal review mode mismatch');
        }
        return review;
    }
    async createUncommittedReview(branch, activate = true) {
        const review = await this.createReviewInternal(branch, branch, 'uncommitted', activate);
        if (review.mode !== 'uncommitted') {
            throw new Error('Internal review mode mismatch');
        }
        return review;
    }
    async createReview(sourceBranch, targetBranch, mode) {
        return this.createReviewInternal(sourceBranch, targetBranch, mode, true);
    }
    async createReviewInternal(sourceBranch, targetBranch, mode, activate) {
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
        const identity = JSON.stringify([mode, sourceBranch, targetBranch]);
        let creation = this.pendingReviewCreations.get(identity);
        if (!creation) {
            creation = this.resolveAndStoreReview(sourceBranch, targetBranch, mode, this.creationEpoch);
            this.pendingReviewCreations.set(identity, creation);
        }
        let review;
        try {
            review = await creation;
        }
        finally {
            if (this.pendingReviewCreations.get(identity) === creation) {
                this.pendingReviewCreations.delete(identity);
            }
        }
        if (activate) {
            this.setActiveReview(review.id);
        }
        return review;
    }
    async resolveAndStoreReview(sourceBranch, targetBranch, mode, creationEpoch) {
        let review;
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
        }
        else {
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
    findReviewByIdentity(sourceBranch, targetBranch, mode) {
        return this.registry.reviews.find(review => mode === 'branch'
            ? review.mode === 'branch'
                && review.baseBranch === sourceBranch
                && review.targetBranch === targetBranch
            : review.mode === 'uncommitted' && review.branch === targetBranch);
    }
    getPreferredBaseBranch() {
        return this.registry.preferredBaseBranch;
    }
    setPreferredBaseBranch(branch) {
        if (!branch) {
            return;
        }
        this.mutateRegistry(() => { this.registry.preferredBaseBranch = branch; });
    }
    /**
     * Put the preferred base back to `replacement`, but only if it still is
     * `expected` (checked under the registry lock): another window may have
     * chosen a newer base meanwhile.
     */
    restorePreferredBaseBranch(expected, replacement) {
        this.mutateRegistry(() => {
            if (this.registry.preferredBaseBranch === expected) {
                this.registry.preferredBaseBranch = replacement;
            }
        });
    }
    getActiveMode() {
        return this.getActiveReview()?.mode ?? this.registry.activeMode;
    }
    setActiveMode(mode) {
        this.mutateRegistry(() => { this.registry.activeMode = mode; });
    }
    getReviewMode(review) {
        return review.mode;
    }
    isUncommittedReview(review) {
        return review?.mode === 'uncommitted';
    }
    getReviewSourceTarget(review) {
        return (0, types_1.getReviewSourceTarget)(review);
    }
    updateBranchReviewFallbackCommits(reviewId, sourceCommit, targetCommit) {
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
    invalidatePendingCreations() {
        this.creationEpoch++;
        this.pendingReviewCreations.clear();
    }
    deleteReview(id) {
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
            fs.rmSync(this.getReviewDir(review), { recursive: true, force: true });
            this.registry.reviews = this.registry.reviews.filter(candidate => candidate.id !== id);
            if (this.registry.activeReviewId === id) {
                this.registry.activeReviewId = undefined;
            }
        });
    }
    clearActiveReview() {
        const active = this.getActiveReview();
        if (!active) {
            return false;
        }
        this.deleteReview(active.id);
        return true;
    }
    clearAllReviews() {
        this.invalidatePendingCreations();
        this.mutateRegistry(() => {
            for (const review of this.registry.reviews) {
                fs.rmSync(this.getReviewDir(review), { recursive: true, force: true });
            }
            this.registry.reviews = [];
            this.registry.activeReviewId = undefined;
            this.activeReviewId = undefined;
        });
    }
    setActiveReview(id) {
        return this.mutateRegistry(() => {
            const review = this.getReviewById(id);
            if (!review) {
                return false;
            }
            this.registry.activeReviewId = review.id;
            this.activeReviewId = review.id;
            this.registry.activeMode = review.mode;
            if (review.mode === 'branch') {
                this.registry.preferredBaseBranch = review.baseBranch;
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
    reloadFromDisk() {
        const previous = this.registry;
        const before = JSON.stringify(previous.reviews);
        try {
            // Read directly: existsSync() reports false for an access error
            // too, which must not look like every review was deleted.
            const parsed = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
            if (!isCurrentRegistry(parsed)) {
                return;
            }
            this.registry = parsed;
        }
        catch (error) {
            if ((0, guards_1.isMissing)(error)) {
                this.registry = EMPTY_REGISTRY();
            }
            else {
                this.registry = previous;
                return;
            }
        }
        if (JSON.stringify(this.registry.reviews) !== before) {
            this._onDidChange.fire();
        }
    }
    /** No registry existed when the workspace opened and no review was made since. */
    isFirstUse() {
        return !this.registryExistedAtLoad
            && !this.registryChangedThisSession
            && this.listReviews().length === 0;
    }
    getActiveReview() {
        return this.activeReviewId
            ? this.getReviewById(this.activeReviewId)
            : undefined;
    }
    /** Clear only the active pointer; saved reviews and comments remain intact. */
    /**
     * Forget this window's active review without persisting it, for when the
     * registry cannot be written. The saved startup review stays as it was.
     */
    deactivateLocally() {
        if (this.activeReviewId !== undefined) {
            this.activeReviewId = undefined;
            this._onDidChange.fire();
        }
    }
    deactivateReview() {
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
    listReviews() {
        return [...this.registry.reviews];
    }
    getReviewById(id) {
        return this.registry.reviews.find(review => review.id === id);
    }
    findReviewByBranch(branch, mode) {
        return this.registry.reviews.find(review => {
            if (mode && review.mode !== mode) {
                return false;
            }
            return review.mode === 'uncommitted'
                ? review.branch === branch
                : review.baseBranch === branch || review.targetBranch === branch;
        });
    }
    getReviewDir(review) {
        if (!(0, guards_1.isUuid)(review.id)) {
            throw new Error(`Invalid review id: ${review.id}`);
        }
        return path.join(this.reviewsDir, review.id.toLowerCase());
    }
    getCommentsFilePath(review) {
        return path.join(this.getReviewDir(review), 'comments.json');
    }
    getReviewedFiles() {
        return [...(this.getActiveReview()?.reviewedFiles ?? [])];
    }
    setReviewedFiles(files) {
        // Capture the UI's owner before reloading another window's active pointer.
        const id = this.activeReviewId;
        this.mutateRegistry(() => {
            const review = id ? this.getReviewById(id) : undefined;
            if (review) {
                review.reviewedFiles = [...files];
            }
        });
    }
    dispose() {
        this._onDidChange.dispose();
    }
}
exports.ReviewRegistry = ReviewRegistry;
function isCurrentRegistry(value) {
    if (!(0, guards_1.isRecord)(value)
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
function isCurrentReview(value) {
    if (!(0, guards_1.isRecord)(value)
        || typeof value.id !== 'string'
        || !(0, guards_1.isUuid)(value.id)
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
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
