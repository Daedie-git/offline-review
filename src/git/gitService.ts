import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    BranchDiffPlan,
    CommitInfo,
    DiffDocument,
    DiffPlan,
    FileChange,
    FileChangeStatus,
    GitApi,
    GitRepository,
    GitWorktreeInfo,
    Review,
    WorktreeDiffDocument,
    WorktreeDiffPlan,
} from '../types';
import { isFullObjectId, isUuid } from '../util/guards';

const MAX_GIT_OUTPUT = 10 * 1024 * 1024;
// Anchor matching decodes one file at a time. Larger worktree files have no placement.
const MAX_WORKTREE_ANCHOR_BYTES = 64 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT = 30_000;
const GIT_URI_SCHEME = 'git-local-review';
const REVIEW_STORAGE_PATHS = [
    '.vscode/offline-reviews',
] as const;

export interface FileDiffUris {
    readonly left: vscode.Uri;
    readonly right: vscode.Uri;
}

/** Local branches were listed, but the remote-tracking branch list could not be read. */
export class RemoteBranchesUnavailableError extends Error {
    constructor(readonly localBranches: string[], readonly cause: unknown) {
        super('Remote branches unavailable');
    }
}

export type BranchOutcome = { status: 'success'; value: string[] } | { status: 'failed'; error: unknown };

export interface BranchOutcomes {
    local: BranchOutcome;
    remote: BranchOutcome | { status: 'not-attempted' };
}

export type GitFileContentResult =
    | { readonly status: 'available'; readonly content: string }
    | { readonly status: 'unavailable' };

/** A checkout identity transition, including entering or leaving detached HEAD. */
export interface GitCheckoutChange {
    readonly previousBranch: string | undefined;
    readonly branch: string | undefined;
}

export interface ParsedDiffDocumentUri {
    readonly filePath: string;
    readonly side: 'original' | 'modified' | undefined;
    readonly reviewId: string | undefined;
    /** Captured checkout used for modified-side language forwarding. */
    readonly worktreeRoot: string | undefined;
    readonly document: DiffDocument;
}

/** Build a virtual-document URI from an already resolved document decision. */
export function getDiffDocumentUri(
    document: DiffDocument,
    filePath: string,
    side?: 'original' | 'modified',
    reviewId?: string,
    capturedWorktreeRoot?: string
): vscode.Uri {
    const query = new URLSearchParams({
        ref: document.kind === 'worktree' ? GitService.WORKTREE_REF : document.ref,
    });
    const worktreeRoot = document.kind === 'worktree'
        ? document.worktreeRoot
        : capturedWorktreeRoot;
    if (worktreeRoot) {
        query.set('worktreeRoot', normalizeRoot(worktreeRoot));
    }
    if (side) {
        query.set('side', side);
    }
    const ownerId = document.kind === 'worktree' ? document.reviewId : reviewId;
    if (ownerId) {
        query.set('reviewId', ownerId);
    }
    if (document.kind === 'worktree') {
        query.set('head', document.headCommit);
        query.set('planId', document.planId);
    }

    return vscode.Uri.from({
        scheme: GIT_URI_SCHEME,
        authority: 'authority',
        path: `/${filePath}`,
        query: query.toString(),
    });
}

/** Parse and validate one URI before it can reach Git or the working tree. */
export function parseDiffDocumentUri(uri: vscode.Uri): ParsedDiffDocumentUri | undefined {
    if (uri.scheme !== GIT_URI_SCHEME || uri.authority !== 'authority') {
        return undefined;
    }
    const filePath = uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
    if (!isSafeRelativeGitPath(filePath)) {
        return undefined;
    }

    const query = new URLSearchParams(uri.query);
    const ref = query.get('ref');
    const sideValue = query.get('side');
    if (sideValue !== null && sideValue !== 'original' && sideValue !== 'modified') {
        return undefined;
    }
    const side = sideValue ?? undefined;
    const reviewId = query.get('reviewId') ?? undefined;
    const rootValue = query.get('worktreeRoot');
    const worktreeRoot = rootValue && isAbsoluteNormalizedRoot(rootValue)
        ? rootValue
        : undefined;
    if (rootValue && !worktreeRoot) {
        return undefined;
    }

    if (ref === GitService.WORKTREE_REF) {
        const headCommit = query.get('head');
        const planId = query.get('planId');
        if (side !== 'modified' || !reviewId || !isUuid(reviewId)
            || !headCommit || !isFullObjectId(headCommit)
            || !planId || !isUuid(planId) || !worktreeRoot) {
            return undefined;
        }
        return {
            filePath,
            side,
            reviewId,
            worktreeRoot,
            document: {
                kind: 'worktree',
                reviewId,
                headCommit,
                planId,
                worktreeRoot,
            },
        };
    }

    if (!ref || !isFullObjectId(ref) || (reviewId && !isUuid(reviewId))) {
        return undefined;
    }
    return {
        filePath,
        side,
        reviewId,
        worktreeRoot,
        document: { kind: 'git', ref },
    };
}

export function getFileDiffUris(plan: DiffPlan, change: FileChange): FileDiffUris {
    const leftPath = change.status === 'renamed' && change.oldFilePath
        ? change.oldFilePath
        : change.filePath;
    return Object.freeze({
        left: getDiffDocumentUri(
            plan.left,
            leftPath,
            'original',
            plan.reviewId,
            plan.worktreeRoot
        ),
        right: getDiffDocumentUri(
            plan.right,
            change.filePath,
            'modified',
            plan.reviewId,
            plan.worktreeRoot
        ),
    });
}

export class GitService {
    static readonly WORKTREE_REF = 'WORKTREE';

    private repo: GitRepository | undefined;
    /** Original workspace location; storage and repository discovery stay here. */
    private readonly localWorkspaceRoot: string;
    /** Repository top-level for the checkout containing the workspace. */
    private localWorktreeRoot: string;
    /** Session-only review context, reset to Local on each activation. */
    private selectedWorktreeRoot: string;
    /** Last-request-wins guard for overlapping webview selection messages. */
    private worktreeSelectionGeneration = 0;

    private readonly _onDidChangeWorktreeSelection = new vscode.EventEmitter<GitWorktreeInfo>();
    readonly onDidChangeWorktreeSelection = this._onDidChangeWorktreeSelection.event;

    private readonly _onDidChangeCheckout = new vscode.EventEmitter<GitCheckoutChange>();
    readonly onDidChangeCheckout = this._onDidChangeCheckout.event;
    private readonly _onDidChangeHead = new vscode.EventEmitter<void>();
    readonly onDidChangeHead = this._onDidChangeHead.event;
    /** Any repository state change, including fetched or moved branch refs. */
    private readonly _onDidChangeRepositoryState = new vscode.EventEmitter<void>();
    readonly onDidChangeRepositoryState = this._onDidChangeRepositoryState.event;
    /** The repository opened after initialize() already gave up waiting. */
    private readonly _onDidOpenRepositoryLate = new vscode.EventEmitter<void>();
    readonly onDidOpenRepositoryLate = this._onDidOpenRepositoryLate.event;
    private _lastBranch: string | undefined;
    private _lastCommit: string | undefined;

    private readonly disposables: vscode.Disposable[] = [
        this._onDidChangeWorktreeSelection,
        this._onDidChangeCheckout,
        this._onDidChangeHead,
        this._onDidChangeRepositoryState,
        this._onDidOpenRepositoryLate,
    ];

    /** @param workspaceRoot The workspace folder the extension was opened on. */
    constructor(workspaceRoot: string) {
        this.localWorkspaceRoot = normalizeRoot(workspaceRoot);
        this.localWorktreeRoot = this.localWorkspaceRoot;
        this.selectedWorktreeRoot = this.localWorkspaceRoot;
    }

    private disposed = false;

    dispose(): void {
        this.disposed = true;
        for (const disposable of this.disposables.splice(0)) {
            disposable.dispose();
        }
    }

    async initialize(): Promise<boolean> {
        const gitExtension = vscode.extensions.getExtension('vscode.git');
        if (!gitExtension) {
            vscode.window.showErrorMessage('Git extension not found');
            return false;
        }

        if (!gitExtension.isActive) {
            await gitExtension.activate();
        }

        const api = gitExtension.exports.getAPI(1) as GitApi;
        try {
            await this.initializeLocalWorktreeRoot();
        } catch {
            return false;
        }
        if (this.disposed) {
            return false;
        }

        const matchingRepository = api.repositories.find(repo =>
            sameRoot(repo.rootUri.fsPath, this.localWorktreeRoot)
        );
        if (matchingRepository) {
            this.repo = matchingRepository;
            this.trackBranchChanges();
            return true;
        }

        return new Promise<boolean>((resolve) => {
            // After the timeout, activation continues without the repository
            // but keeps listening: a slow vscode.git can still open it, and
            // onDidOpenRepositoryLate lets the session restore then. Disposal
            // abandons discovery rather than attaching to a torn-down service.
            let settled = false;
            const settle = (value: boolean): void => {
                if (!settled) {
                    settled = true;
                    resolve(value);
                }
            };
            const stopListening = (): void => {
                clearTimeout(timeout);
                listener.dispose();
                const index = this.disposables.indexOf(cancel);
                if (index >= 0) {
                    this.disposables.splice(index, 1);
                }
            };
            const timeout = setTimeout(() => settle(false), 10_000);
            const listener = api.onDidOpenRepository((repo: GitRepository) => {
                if (!sameRoot(repo.rootUri.fsPath, this.localWorktreeRoot) || this.disposed) {
                    return;
                }
                stopListening();
                this.repo = repo;
                this.trackBranchChanges();
                if (settled) {
                    this._onDidOpenRepositoryLate.fire();
                } else {
                    settle(true);
                }
            });
            const cancel = {
                dispose: () => {
                    stopListening();
                    settle(false);
                },
            };
            this.disposables.push(cancel);
        });
    }

    private async initializeLocalWorktreeRoot(): Promise<void> {
        const root = (await this.execGit(
            ['rev-parse', '--show-toplevel'],
            DEFAULT_GIT_TIMEOUT,
            this.localWorkspaceRoot
        )).trim();
        if (!root || !path.isAbsolute(root)) {
            throw new Error('Git did not return the local worktree root');
        }
        this.localWorktreeRoot = normalizeRoot(root);
        this.selectedWorktreeRoot = this.localWorktreeRoot;
    }

    private trackBranchChanges(): void {
        if (!this.repo || this.disposed) {
            return;
        }

        this._lastBranch = this.repo.state.HEAD?.name;
        this._lastCommit = this.repo.state.HEAD?.commit;
        const disposable = this.repo.state.onDidChange(() => {
            const currentBranch = this.repo?.state.HEAD?.name;
            const currentCommit = this.repo?.state.HEAD?.commit;
            const previousBranch = this._lastBranch;
            const previousCommit = this._lastCommit;
            this._lastBranch = currentBranch;
            this._lastCommit = currentCommit;
            // The state notice wakes earlier failed HEAD checks. Emit it before
            // the new HEAD notice so it cannot wake a check from this event.
            this._onDidChangeRepositoryState.fire();
            if (currentBranch !== previousBranch) {
                this._onDidChangeCheckout.fire({ previousBranch, branch: currentBranch });
            } else if (currentCommit !== previousCommit) {
                this._onDidChangeHead.fire();
            }
        });
        this.disposables.push(disposable);
    }

    getLocalWorkspaceRoot(): string {
        return this.localWorkspaceRoot;
    }

    getSelectedWorktreeRoot(): string {
        return this.selectedWorktreeRoot;
    }

    isLocalWorktreeSelected(): boolean {
        return sameRoot(this.selectedWorktreeRoot, this.localWorktreeRoot);
    }

    /** Always discover linked worktrees from the original workspace checkout. */
    async listWorktrees(): Promise<GitWorktreeInfo[]> {
        const output = await this.execGit(
            ['worktree', 'list', '--porcelain', '-z'],
            DEFAULT_GIT_TIMEOUT,
            this.localWorkspaceRoot
        );
        return parseWorktreeList(output, this.localWorktreeRoot);
    }

    /** Select one currently linked and accessible checkout for this session. */
    async selectWorktree(root: string, signal?: AbortSignal): Promise<GitWorktreeInfo> {
        signal?.throwIfAborted();
        const generation = ++this.worktreeSelectionGeneration;
        const normalized = normalizeRoot(root);
        const worktrees = await this.listWorktrees();
        signal?.throwIfAborted();
        const currentSelection = (): GitWorktreeInfo | undefined => worktrees.find(candidate =>
            sameRoot(candidate.root, this.selectedWorktreeRoot)
        );
        const selected = worktrees.find(candidate => sameRoot(candidate.root, normalized));
        if (!selected) {
            const current = currentSelection();
            if (generation !== this.worktreeSelectionGeneration && current) {
                return current;
            }
            throw new Error(`The selected Git worktree is no longer linked: ${root}`);
        }
        if (!await this.validateLinkedWorktreeRoot(selected.root)) {
            const current = currentSelection();
            if (generation !== this.worktreeSelectionGeneration && current) {
                return current;
            }
            throw new Error(`The selected Git worktree is no longer available: ${selected.root}`);
        }

        // A slower, older request must not overwrite the user's latest choice.
        signal?.throwIfAborted();
        if (this.disposed || generation !== this.worktreeSelectionGeneration) {
            return currentSelection() ?? selected;
        }

        if (!sameRoot(this.selectedWorktreeRoot, selected.root)) {
            this.selectedWorktreeRoot = selected.root;
            this._onDidChangeWorktreeSelection.fire(selected);
        }
        return selected;
    }

    /** Validate an identity embedded in a virtual URI without trusting its path. */
    async isLinkedWorktreeRoot(root: string): Promise<boolean> {
        if (!isAbsoluteNormalizedRoot(root)) {
            return false;
        }
        try {
            const worktrees = await this.listWorktrees();
            const linked = worktrees.find(candidate => sameRoot(candidate.root, root));
            return Boolean(linked) && await this.validateLinkedWorktreeRoot(root);
        } catch {
            return false;
        }
    }

    /**
     * Revalidate both the filesystem entry and common Git directory. A stale
     * worktree-list path must never authorize an unrelated repository or symlink.
     */
    private async validateLinkedWorktreeRoot(root: string): Promise<boolean> {
        try {
            const stat = await fs.promises.lstat(root);
            if (!stat.isDirectory() || stat.isSymbolicLink()) {
                return false;
            }
            const inside = (await this.execGit(
                ['rev-parse', '--is-inside-work-tree'],
                DEFAULT_GIT_TIMEOUT,
                root
            )).trim();
            if (inside !== 'true') {
                return false;
            }
            const [candidateCommonDir, localCommonDir] = await Promise.all([
                this.getCommonGitDir(root),
                this.getCommonGitDir(this.localWorkspaceRoot),
            ]);
            return sameRoot(candidateCommonDir, localCommonDir);
        } catch {
            return false;
        }
    }

    private async getCommonGitDir(root: string): Promise<string> {
        const commonDir = (await this.execGit(
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            DEFAULT_GIT_TIMEOUT,
            root
        )).trim();
        if (!commonDir || !path.isAbsolute(commonDir)) {
            throw new Error('Git did not return an absolute common directory');
        }
        return normalizeRoot(await fs.promises.realpath(commonDir));
    }

    private async requireLinkedWorktreeRoot(root: string): Promise<void> {
        if (await this.isLinkedWorktreeRoot(root)) {
            return;
        }

        // Fail closed, and return the live selector to Local when an external
        // checkout disappears or is replaced while the extension is running.
        if (!this.disposed && sameRoot(root, this.selectedWorktreeRoot)
            && !sameRoot(root, this.localWorktreeRoot)
            && await this.isLinkedWorktreeRoot(this.localWorktreeRoot)) {
            const worktrees = await this.listWorktrees();
            const local = worktrees.find(candidate => candidate.isLocal);
            if (local && !this.disposed && sameRoot(root, this.selectedWorktreeRoot)) {
                this.worktreeSelectionGeneration++;
                this.selectedWorktreeRoot = local.root;
                this._onDidChangeWorktreeSelection.fire(local);
            }
        }
        throw new Error(`Git worktree is no longer linked to this repository: ${root}`);
    }

    async getBranches(includeRemote?: boolean): Promise<string[]>;
    async getBranches(includeRemote: boolean, options: { outcomes: true }): Promise<BranchOutcomes>;
    async getBranches(includeRemote = false, options?: { outcomes: true }): Promise<string[] | BranchOutcomes> {
        const read = async (remote: boolean): Promise<BranchOutcome> => {
            try {
                if (!this.repo) throw new Error('Git repository unavailable');
                const branches = await this.repo.getBranches({ remote });
                return { status: 'success', value: branches.map(branch => branch.name).filter((name): name is string => Boolean(name)) };
            } catch (error: unknown) {
                return { status: 'failed', error };
            }
        };
        const local = await read(false);
        const remote = includeRemote && local.status === 'success' ? await read(true) : { status: 'not-attempted' } as const;
        if (options) return { local, remote };
        if (local.status === 'failed') throw local.error;
        if (remote.status === 'failed') throw new RemoteBranchesUnavailableError(local.value, remote.error);
        if (remote.status === 'not-attempted') return local.value;
        const localSet = new Set(local.value);
        return [...local.value, ...remote.value.filter(name => !localSet.has(name))];
    }

    /** Whether `worktreeRoot` still has `branch` checked out at `headCommit`. */
    /**
     * Like isCheckoutAt, but says 'unknown' when Git could not be read, so a
     * transient failure is not mistaken for a moved checkout.
     */
    async checkoutState(
        worktreeRoot: string,
        branch: string,
        headCommit: string
    ): Promise<'match' | 'moved' | 'unknown'> {
        try {
            return await this.getCurrentBranchAt(worktreeRoot, true) === branch
                && await this.resolveCommit('HEAD', worktreeRoot) === headCommit
                ? 'match'
                : 'moved';
        } catch {
            // A removed worktree is not a transient failure: confirm membership
            // from the local repository. Only if that fails too is it unknown.
            try {
                const linked = (await this.listWorktrees())
                    .some(worktree => sameRoot(worktree.root, worktreeRoot));
                return linked ? 'unknown' : 'moved';
            } catch {
                return 'unknown';
            }
        }
    }

    async isCheckoutAt(worktreeRoot: string, branch: string, headCommit: string): Promise<boolean> {
        try {
            return await this.getCurrentBranchAt(worktreeRoot, true) === branch
                && await this.resolveCommit('HEAD', worktreeRoot) === headCommit;
        } catch {
            return false;
        }
    }

    async getCurrentBranch(): Promise<string | undefined> {
        const root = this.selectedWorktreeRoot;
        return this.getCurrentBranchAt(root);
    }

    private async getCurrentBranchAt(
        root: string,
        alreadyValidated: boolean = false
    ): Promise<string | undefined> {
        if (!alreadyValidated) {
            await this.requireLinkedWorktreeRoot(root);
        }
        try {
            const branch = (await this.execGit(
                ['symbolic-ref', '--quiet', '--short', 'HEAD'],
                DEFAULT_GIT_TIMEOUT,
                root
            )).trim();
            return branch || undefined;
        } catch (error: unknown) {
            // symbolic-ref --quiet exits 1 for a detached HEAD, not for a
            // repository/process failure. Only a confirmed detach is empty.
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 1) return undefined;
            throw error;
        }
    }

    /** Detect the primary branch from remote metadata without guessing names. */
    async getPrimaryBranch(
        branches?: string[],
        excludeBranch?: string,
        options: { allowUnavailable?: boolean; localFallback?: boolean; offline?: boolean } = {}
    ): Promise<string | undefined> {
        const available = branches ?? await this.getBranches(true).catch(error => {
            if (error instanceof RemoteBranchesUnavailableError) return error.localBranches;
            throw error;
        });
        const { allowUnavailable = false, localFallback = true, offline = false } = options;
        let remotes: string[] = [];
        try {
            remotes = splitLines(await this.execGit(['remote']));
        } catch {
            // A repository without remotes can still use the sole-local fallback.
        }

        const isEligible = (branch: string): boolean => {
            if (!branch || !available.includes(branch)) {
                return false;
            }
            if (!excludeBranch) {
                return true;
            }
            const mirrorsExcluded = remotes.some(remote => branch === `${remote}/${excludeBranch}`);
            return branch !== excludeBranch && !mirrorsExcluded;
        };

        // Prefer the remote-tracking primary (origin/main) over a local copy:
        // a pull request compares against the remote branch, and a stale
        // local main would list files that are already merged upstream.
        const selectRemoteHead = (remote: string, remoteHead: string): string | undefined => {
            const localHead = remoteHead.startsWith(`${remote}/`)
                ? remoteHead.slice(remote.length + 1)
                : remoteHead;
            if (isEligible(remoteHead)) {
                return remoteHead;
            }
            if (isEligible(localHead)) {
                return localHead;
            }
            return allowUnavailable && localHead !== excludeBranch ? localHead : undefined;
        };

        const primaryRemote = remotes.includes('origin') ? 'origin' : remotes[0];
        if (primaryRemote) {
            try {
                const cachedHead = (await this.execGit([
                    'symbolic-ref',
                    '--quiet',
                    '--short',
                    `refs/remotes/${primaryRemote}/HEAD`,
                ])).trim();
                const selected = selectRemoteHead(primaryRemote, cachedHead);
                if (selected) {
                    return selected;
                }
            } catch {
                // The cached symbolic ref is optional.
            }

            // Asking the remote is a network call: only on an explicit request.
            if (!offline) try {
                const output = await this.execGit(
                    ['ls-remote', '--symref', primaryRemote, 'HEAD'],
                    3_000
                );
                const match = /^ref:\s+refs\/heads\/(.+)\s+HEAD$/m.exec(output);
                if (match) {
                    const selected = selectRemoteHead(primaryRemote, `${primaryRemote}/${match[1]}`);
                    if (selected) {
                        return selected;
                    }
                }
            } catch {
                // Stay usable offline.
            }
        }

        return localFallback ? this.getSoleLocalBranch(excludeBranch) : undefined;
    }

    /** The remote-tracking branch `branch` is configured to track (a local lookup). */
    async getUpstreamBranch(branch: string): Promise<string | undefined> {
        const ref = `refs/heads/${branch}`;
        const output = await this.execGit(['for-each-ref', '--format=%(refname)%00%(upstream:short)', '--', ref]);
        // for-each-ref also matches descendants of a ref that is no longer present.
        const entry = splitLines(output).map(line => line.split('\0')).find(([name]) => name === ref);
        return entry?.[1] || undefined;
    }

    async getSoleLocalBranch(excludeBranch?: string): Promise<string | undefined> {
        const localBranches = await this.getBranches(false);
        const alternatives = excludeBranch
            ? localBranches.filter(branch => branch !== excludeBranch)
            : localBranches;
        return alternatives.length === 1 ? alternatives[0] : undefined;
    }

    async getCommitHash(ref: string, worktreeRoot?: string): Promise<string> {
        return this.resolveCommit(ref, worktreeRoot);
    }

    /** Verify an endpoint before publishing; only a confirmed missing ref may fall back. */
    async verifyComparisonCommit(ref: string, fallback: string, worktreeRoot: string): Promise<string> {
        try {
            return await this.getCommitHash(ref, worktreeRoot);
        } catch (lookupError: unknown) {
            try {
                await this.execGit(['rev-parse', '--verify', '--quiet', '--end-of-options', ref], DEFAULT_GIT_TIMEOUT, worktreeRoot);
            } catch (error: unknown) {
                // A broken ref can also exit 1, but Git reports a diagnostic.
                if (typeof error === 'object' && error !== null && 'code' in error && error.code === 1
                    && 'stderr' in error && error.stderr === '') {
                    return this.getCommitHash(fallback, worktreeRoot);
                }
                throw error;
            }
            throw lookupError;
        }
    }

    async isCurrentBranch(branch: string): Promise<boolean> {
        return (await this.getCurrentBranch()) === branch;
    }

    async checkoutBranch(branch: string, signal?: AbortSignal, worktreeRoot = this.selectedWorktreeRoot): Promise<void> {
        signal?.throwIfAborted();
        if (!branch) {
            throw new Error('Cannot switch to an empty branch name');
        }
        await this.requireLinkedWorktreeRoot(worktreeRoot);
        signal?.throwIfAborted();
        if (!sameRoot(worktreeRoot, this.selectedWorktreeRoot)) {
            throw new Error('The selected worktree changed before checkout');
        }
        // Once started, let Git finish changing the worktree even if the review is revoked.
        await this.execGit(['checkout', branch], DEFAULT_GIT_TIMEOUT, worktreeRoot);
    }

    /** Resolve a persisted review into one explicit, immutable diff strategy. */
    async prepareDiffPlan(review: Review): Promise<DiffPlan> {
        // Capture before the first await so a concurrent selector change cannot
        // mix Git commands or document identities from two linked checkouts.
        const worktreeRoot = this.selectedWorktreeRoot;
        await this.requireLinkedWorktreeRoot(worktreeRoot);
        if (review.mode === 'branch') {
            // Resolve branch names on every refresh so newly-created commits are
            // included, then freeze this refresh to immutable object IDs. Saved
            // commits remain a fallback for reviews whose branches were deleted.
            const [baseCommit, targetCommit] = await Promise.all([
                this.resolveCommitWithFallback(
                    review.baseBranch,
                    review.sourceCommit,
                    worktreeRoot
                ),
                this.resolveCommitWithFallback(
                    review.targetBranch,
                    review.targetCommit,
                    worktreeRoot
                ),
            ]);
            const mergeBaseCommit = (await this.execGit([
                'merge-base',
                baseCommit,
                targetCommit,
            ], DEFAULT_GIT_TIMEOUT, worktreeRoot)).trim();
            if (!isFullObjectId(mergeBaseCommit)) {
                throw new Error('Git did not return an immutable merge-base commit');
            }

            const left = Object.freeze({ kind: 'git' as const, ref: mergeBaseCommit });
            const right = Object.freeze({ kind: 'git' as const, ref: targetCommit });
            return Object.freeze<BranchDiffPlan>({
                kind: 'branch',
                reviewId: review.id,
                worktreeRoot,
                baseBranch: review.baseBranch,
                targetBranch: review.targetBranch,
                baseCommit,
                mergeBaseCommit,
                targetCommit,
                left,
                right,
            });
        }

        const currentBranch = await this.getCurrentBranchAt(worktreeRoot, true);
        if (!currentBranch) {
            throw new Error('Cannot review uncommitted changes from detached HEAD');
        }
        if (currentBranch !== review.branch) {
            throw new Error(
                `Uncommitted review is saved for branch "${review.branch}", but "${currentBranch}" is checked out`
            );
        }

        const headCommit = await this.resolveCommit('HEAD', worktreeRoot);
        const planId = crypto.randomUUID();
        const left = Object.freeze({ kind: 'git' as const, ref: headCommit });
        const right = Object.freeze<WorktreeDiffDocument>({
            kind: 'worktree',
            reviewId: review.id,
            headCommit,
            planId,
            worktreeRoot,
        });
        return Object.freeze<WorktreeDiffPlan>({
            kind: 'worktree',
            reviewId: review.id,
            worktreeRoot,
            branch: review.branch,
            headCommit,
            planId,
            left,
            right,
        });
    }

    async getChangedFiles(plan: DiffPlan, signal?: AbortSignal): Promise<FileChange[]> {
        signal?.throwIfAborted();
        this.assertValidPlan(plan);
        await this.requireLinkedWorktreeRoot(plan.worktreeRoot);
        signal?.throwIfAborted();
        const output = plan.kind === 'branch'
            ? await this.execGit([
                'diff',
                '--no-ext-diff',
                '--name-status',
                '-z',
                '--find-renames',
                plan.mergeBaseCommit,
                plan.targetCommit,
                '--',
            ], DEFAULT_GIT_TIMEOUT, plan.worktreeRoot)
            : await this.execGit([
                'diff',
                '--no-ext-diff',
                '--name-status',
                '-z',
                '--find-renames',
                plan.headCommit,
                '--',
            ], DEFAULT_GIT_TIMEOUT, plan.worktreeRoot);

        signal?.throwIfAborted();
        // Review metadata is implementation state, never user-authored review
        // content—even when the host repository does not ignore these paths.
        const files = parseNameStatus(output).filter(change =>
            !this.isReviewStoragePath(change.filePath, plan.worktreeRoot)
            && (!change.oldFilePath || !this.isReviewStoragePath(change.oldFilePath, plan.worktreeRoot))
        );
        if (plan.kind === 'worktree') {
            const untrackedOutput = await this.execGit([
                'ls-files',
                '--others',
                '--exclude-standard',
                '-z',
                '--',
            ], DEFAULT_GIT_TIMEOUT, plan.worktreeRoot);
            const seen = new Set(files.map(file => file.filePath));
            for (const filePath of splitNul(untrackedOutput)) {
                if (!this.isReviewStoragePath(filePath, plan.worktreeRoot) && !seen.has(filePath)) {
                    files.push({ status: 'added', filePath });
                    seen.add(filePath);
                }
            }
        }
        signal?.throwIfAborted();
        return files;
    }

    private isReviewStoragePath(filePath: string, worktreeRoot: string): boolean {
        if (isReviewStoragePath(filePath)) {
            return true;
        }
        const storagePath = path.relative(this.localWorktreeRoot,
            path.join(this.localWorkspaceRoot, '.vscode', 'offline-reviews'));
        const storageRoot = path.resolve(worktreeRoot, storagePath);
        const absolutePath = path.resolve(worktreeRoot, filePath);
        return isPathInside(storageRoot, absolutePath, true);
    }

    getFileUri(ref: string, filePath: string, side?: 'original' | 'modified'): vscode.Uri {
        assertFullObjectId(ref, 'document ref');
        return getDiffDocumentUri({ kind: 'git', ref }, filePath, side);
    }

    getWorkingTreeFileUri(plan: WorktreeDiffPlan, filePath: string): vscode.Uri {
        this.assertValidPlan(plan);
        return getDiffDocumentUri(plan.right, filePath, 'modified', plan.reviewId);
    }

    getFileDiffUris(plan: DiffPlan, change: FileChange): FileDiffUris {
        return getFileDiffUris(plan, change);
    }

    async getFileContent(document: DiffDocument, filePath: string): Promise<string> {
        const result = await this.getFileContentResult(document, filePath);
        return result.status === 'available' ? result.content : '';
    }

    /** Read the exact bytes used for both hashing and positioning worktree anchors. */
    async getWorktreeAnchorBytes(
        document: WorktreeDiffDocument, filePath: string, signal?: AbortSignal,
        validatedRoots = new Map<string, Promise<boolean>>()
    ): Promise<Buffer | undefined> {
        const root = document.worktreeRoot;
        let validated = validatedRoots.get(root);
        if (!validated) {
            validated = this.isLinkedWorktreeRoot(root).catch(() => false);
            validatedRoots.set(root, validated);
        }
        if (!await validated) return undefined;
        return this.readWorkingTreePath(root, filePath,
            realFile => readBoundedAnchorFile(realFile, signal), link => fs.promises.readlink(link, 'buffer'));
    }

    /** Read content while preserving the distinction between an empty blob and failure. */
    async getFileContentResult(
        document: DiffDocument,
        filePath: string
    ): Promise<GitFileContentResult> {
        if (!isSafeRelativeGitPath(filePath)) {
            return { status: 'unavailable' };
        }
        if (document.kind === 'worktree') {
            return this.getWorkingTreeFileContentResult(document.worktreeRoot, filePath);
        }
        if (!isFullObjectId(document.ref)) {
            return { status: 'unavailable' };
        }

        try {
            // Linked worktrees share object storage. Reading immutable objects
            // from Local avoids trusting a root supplied by a virtual URI.
            const content = await this.execGit(
                ['cat-file', 'blob', `${document.ref}:${filePath}`],
                DEFAULT_GIT_TIMEOUT,
                this.localWorkspaceRoot
            );
            return { status: 'available', content };
        } catch {
            return { status: 'unavailable' };
        }
    }

    async getCommitsForDiff(plan: DiffPlan): Promise<CommitInfo[]> {
        if (plan.kind === 'worktree') {
            return [];
        }
        await this.requireLinkedWorktreeRoot(plan.worktreeRoot);
        return this.getCommitsBetween(
            plan.mergeBaseCommit,
            plan.targetCommit,
            plan.worktreeRoot
        );
    }

    /** Both arguments must be immutable commit hashes. */
    async getCommitsBetween(
        sourceCommit: string,
        targetCommit: string,
        worktreeRoot: string = this.selectedWorktreeRoot
    ): Promise<CommitInfo[]> {
        assertFullObjectId(sourceCommit, 'source commit');
        assertFullObjectId(targetCommit, 'target commit');
        const fieldSeparator = '\u001f';
        const recordSeparator = '\u001e';
        const format = [
            '%H',
            '%h',
            '%s',
            '%an',
            '%aI',
            '%ar',
        ].join(fieldSeparator) + recordSeparator;

        try {
            const output = await this.execGit([
                'log',
                `--format=${format}`,
                `${sourceCommit}..${targetCommit}`,
                '--',
            ], DEFAULT_GIT_TIMEOUT, worktreeRoot);
            return output
                .split(recordSeparator)
                .map(record => record.replace(/^\n+|\n+$/g, ''))
                .filter(Boolean)
                .map(record => {
                    const [hash, shortHash, message, author, date, relativeDate] = record.split(fieldSeparator);
                    return { hash, shortHash, message, author, date, relativeDate };
                });
        } catch {
            return [];
        }
    }

    private async resolveCommitWithFallback(
        ref: string,
        fallbackCommit: string,
        worktreeRoot: string
    ): Promise<string> {
        try {
            return await this.resolveCommit(ref, worktreeRoot);
        } catch (error) {
            if (!fallbackCommit) {
                throw error;
            }
            return this.resolveCommit(fallbackCommit, worktreeRoot);
        }
    }

    private async resolveCommit(
        ref: string,
        worktreeRoot: string = this.selectedWorktreeRoot
    ): Promise<string> {
        if (!ref) {
            throw new Error('Cannot resolve an empty Git ref');
        }
        const resolved = (await this.execGit([
            'rev-parse',
            '--verify',
            '--end-of-options',
            `${ref}^{commit}`,
        ], DEFAULT_GIT_TIMEOUT, worktreeRoot)).trim();
        if (!isFullObjectId(resolved)) {
            throw new Error(`Git ref "${ref}" did not resolve to a full commit hash`);
        }
        return resolved;
    }

    private async getWorkingTreeFileContentResult(
        worktreeRoot: string,
        filePath: string
    ): Promise<GitFileContentResult> {
        if (!await this.isLinkedWorktreeRoot(worktreeRoot).catch(() => false)) return { status: 'unavailable' };
        const content = await this.readWorkingTreePath(worktreeRoot, filePath,
            realFile => fs.promises.readFile(realFile, 'utf8'),
            symlink => fs.promises.readlink(symlink, 'utf8'));
        return content === undefined ? { status: 'unavailable' } : { status: 'available', content };
    }

    /** The caller has verified the worktree root. Do not follow out-of-tree links. */
    private async readWorkingTreePath<T>(
        worktreeRoot: string, filePath: string, readFile: (file: string) => Promise<T>, readLink: (file: string) => Promise<T>
    ): Promise<T | undefined> {
        try {
            if (!isSafeRelativeGitPath(filePath)) return undefined;
            const root = normalizeRoot(worktreeRoot);
            const absolutePath = path.resolve(root, filePath);
            if (!isPathInside(root, absolutePath)) return undefined;

            // Resolve the parent to prevent an untracked symlinked directory
            // from turning a forged virtual URI into an arbitrary file read.
            const [realRoot, realParent] = await Promise.all([
                fs.promises.realpath(root),
                fs.promises.realpath(path.dirname(absolutePath)),
            ]);
            if (!isPathInside(realRoot, realParent, true)) return undefined;

            const stat = await fs.promises.lstat(absolutePath);
            if (stat.isSymbolicLink()) return await readLink(absolutePath);
            if (!stat.isFile()) return undefined;
            const realFile = await fs.promises.realpath(absolutePath);
            return isPathInside(realRoot, realFile) ? await readFile(realFile) : undefined;
        } catch {
            return undefined;
        }
    }

    private assertValidPlan(plan: DiffPlan): void {
        if (!isAbsoluteNormalizedRoot(plan.worktreeRoot)) {
            throw new Error('DiffPlan worktree root is not an absolute normalized path');
        }
        if (plan.kind === 'branch') {
            assertFullObjectId(plan.baseCommit, 'base commit');
            assertFullObjectId(plan.mergeBaseCommit, 'merge-base commit');
            assertFullObjectId(plan.targetCommit, 'target commit');
            if (plan.left.ref !== plan.mergeBaseCommit || plan.right.ref !== plan.targetCommit) {
                throw new Error('Branch DiffPlan document refs do not match its immutable commits');
            }
            return;
        }

        assertFullObjectId(plan.headCommit, 'HEAD commit');
        if (plan.left.ref !== plan.headCommit
            || plan.right.kind !== 'worktree'
            || plan.right.reviewId !== plan.reviewId
            || plan.right.headCommit !== plan.headCommit
            || plan.right.planId !== plan.planId
            || !sameRoot(plan.right.worktreeRoot, plan.worktreeRoot)
            || !isUuid(plan.planId)) {
            throw new Error('Worktree DiffPlan document refs do not match its strategy');
        }
    }

    private execGit(
        args: readonly string[],
        timeout: number = DEFAULT_GIT_TIMEOUT,
        worktreeRoot: string = this.selectedWorktreeRoot
    ): Promise<string> {
        if (this.disposed) {
            return Promise.reject(new Error('Git service has been disposed'));
        }
        if (!worktreeRoot) {
            return Promise.reject(new Error('No workspace folder is open'));
        }

        return new Promise<string>((resolve, reject) => {
            cp.execFile('git', [...args], {
                cwd: worktreeRoot,
                encoding: 'utf8',
                maxBuffer: MAX_GIT_OUTPUT,
                timeout,
                env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
            }, (error, stdout, stderr) => {
                if (error) {
                    reject(Object.assign(new Error(stderr || error.message), { code: error.code, stderr }));
                } else {
                    resolve(stdout);
                }
            });
        });
    }
}

/** Parse NUL-delimited porcelain without treating spaces or newlines as separators. */
export function parseWorktreeList(
    output: string,
    localWorktreeRoot: string
): GitWorktreeInfo[] {
    const records: string[][] = [];
    let record: string[] = [];
    for (const token of output.split('\0')) {
        if (token === '') {
            if (record.length > 0) {
                records.push(record);
                record = [];
            }
        } else {
            record.push(token);
        }
    }
    if (record.length > 0) {
        records.push(record);
    }

    const localRoot = normalizeRoot(localWorktreeRoot);
    const worktrees: GitWorktreeInfo[] = [];
    for (const fields of records) {
        let root: string | undefined;
        let headCommit: string | undefined;
        let branch: string | undefined;
        let detached = false;
        let unavailable = false;
        for (const field of fields) {
            const separator = field.indexOf(' ');
            const key = separator === -1 ? field : field.slice(0, separator);
            const value = separator === -1 ? '' : field.slice(separator + 1);
            switch (key) {
                case 'worktree':
                    root = value;
                    break;
                case 'HEAD':
                    headCommit = value;
                    break;
                case 'branch':
                    branch = value.startsWith('refs/heads/')
                        ? value.slice('refs/heads/'.length)
                        : value;
                    break;
                case 'detached':
                    detached = true;
                    break;
                case 'bare':
                case 'prunable':
                    unavailable = true;
                    break;
            }
        }
        if (unavailable || !root || !path.isAbsolute(root)
            || !headCommit || !isFullObjectId(headCommit)) {
            continue;
        }
        const normalizedRoot = normalizeRoot(root);
        worktrees.push(Object.freeze({
            root: normalizedRoot,
            headCommit,
            branch: detached ? undefined : branch,
            detached: detached || !branch,
            isLocal: sameRoot(normalizedRoot, localRoot),
        }));
    }
    return worktrees;
}

function parseNameStatus(output: string): FileChange[] {
    const tokens = splitNul(output);
    const files: FileChange[] = [];
    for (let index = 0; index < tokens.length;) {
        const statusToken = tokens[index++];
        const statusChar = statusToken.charAt(0);
        if (statusChar === 'R' || statusChar === 'C') {
            const oldFilePath = tokens[index++];
            const filePath = tokens[index++];
            if (oldFilePath === undefined || filePath === undefined) {
                break;
            }
            files.push(statusChar === 'R'
                ? { status: 'renamed', filePath, oldFilePath }
                : { status: 'added', filePath });
            continue;
        }

        const filePath = tokens[index++];
        if (filePath === undefined) {
            break;
        }
        files.push({ status: toFileChangeStatus(statusChar), filePath });
    }
    return files;
}

async function readBoundedAnchorFile(file: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    signal?.throwIfAborted();
    const handle = await fs.promises.open(file, 'r');
    try {
        const { size } = await handle.stat();
        if (size > MAX_WORKTREE_ANCHOR_BYTES) return undefined;
        // Leave room for one extra byte to distinguish the size cap from EOF.
        const limit = MAX_WORKTREE_ANCHOR_BYTES + 1;
        let bytes = Buffer.allocUnsafe(size + 1);
        let offset = 0;
        for (;;) {
            signal?.throwIfAborted();
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) return bytes.subarray(0, offset);
            offset += bytesRead;
            if (offset === limit) return undefined;
            if (offset === bytes.length) {
                const larger = Buffer.allocUnsafe(Math.min(limit, Math.max(bytes.length * 2, 4096)));
                bytes.copy(larger);
                bytes = larger;
            }
        }
    } finally {
        await handle.close();
    }
}

function toFileChangeStatus(statusChar: string): FileChangeStatus {
    switch (statusChar) {
        case 'A': return 'added';
        case 'D': return 'deleted';
        default: return 'modified';
    }
}

function splitNul(output: string): string[] {
    const tokens = output.split('\0');
    if (tokens[tokens.length - 1] === '') {
        tokens.pop();
    }
    return tokens;
}

function splitLines(output: string): string[] {
    return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function normalizeRoot(root: string): string {
    return root ? path.resolve(root) : '';
}

function sameRoot(left: string, right: string): boolean {
    const normalizedLeft = normalizeRoot(left);
    const normalizedRight = normalizeRoot(right);
    return process.platform === 'win32'
        ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
        : normalizedLeft === normalizedRight;
}

function isAbsoluteNormalizedRoot(root: string): boolean {
    if (!root || root.includes('\0') || !path.isAbsolute(root)) {
        return false;
    }
    const normalized = normalizeRoot(root);
    return process.platform === 'win32'
        ? root.toLowerCase() === normalized.toLowerCase()
        : root === normalized;
}

function isSafeRelativeGitPath(filePath: string): boolean {
    if (!filePath || filePath.includes('\0') || path.isAbsolute(filePath)) {
        return false;
    }
    return !filePath.split(/[\\/]/).some(segment => segment === '..' || segment === '');
}

function isReviewStoragePath(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    return REVIEW_STORAGE_PATHS.some(storagePath =>
        normalized === storagePath || normalized.startsWith(`${storagePath}/`)
    );
}

function isPathInside(root: string, candidate: string, allowEqual: boolean = false): boolean {
    const relative = path.relative(root, candidate);
    if (relative === '') {
        return allowEqual;
    }
    return relative !== '..'
        && !relative.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relative);
}

function assertFullObjectId(value: string, label: string): void {
    if (!isFullObjectId(value)) {
        throw new Error(`DiffPlan ${label} is not an immutable full Git object id`);
    }
}
