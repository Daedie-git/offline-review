import * as vscode from 'vscode';
import { GitService, RemoteBranchesUnavailableError } from '../git/gitService';
import { ReviewRegistry } from '../services/reviewRegistry';
import { DiffPlan, GitWorktreeInfo, Review, ReviewMode } from '../types';
import { errorMessage } from '../util/guards';
import { getNonce } from './webviewNonce';

interface BranchSelection {
    base: string;
    compare: string;
}

interface ReviewViewState {
    review?: Review;
    currentBranch?: string;
    base?: string;
    compare?: string;
    mode?: ReviewMode;
}

interface BranchList {
    branches: string[];
    remotesUnavailable: boolean;
}

export class BranchSelectorWebviewProvider implements vscode.WebviewViewProvider {
    /** Lists whose refresh failure has been reported since they last succeeded. */
    private readonly refreshFailuresReported = new Set<'branches' | 'worktrees'>();
    private readonly gitFailures = new Set<'checkout' | 'branches' | 'worktrees'>();
    private remotesUnavailable = false;
    private retrying = false;
    private retryAgain = false;
    public static readonly viewType = 'localPrReview.branchSelector';

    private view: vscode.WebviewView | undefined;
    private messages: vscode.Disposable | undefined;
    private worktreePick: AbortController | undefined;
    private readonly _onDidSelectBranches = new vscode.EventEmitter<BranchSelection>();
    readonly onDidSelectBranches = this._onDidSelectBranches.event;

    private baseBranch: string;
    private inferredBase = false;
    private compareBranch = '';
    private mode: ReviewMode;
    private currentBranch = '';
    private branches: string[] = [];
    private worktrees: GitWorktreeInfo[] = [];
    private stateGeneration = 0;
    private branchGeneration = 0;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly gitService: GitService,
        private readonly reviewRegistry: ReviewRegistry,
        private readonly displayedPlan?: () => DiffPlan | undefined
    ) {
        this.baseBranch = reviewRegistry.getPreferredBaseBranch() ?? '';
        this.mode = reviewRegistry.getActiveMode();
        this.applyReview(reviewRegistry.getActiveReview());
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ): void {
        this.stateGeneration++;
        this.branchGeneration++;
        this.view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
        };
        webviewView.webview.html = this.getHtml(webviewView.webview);
        this.messages?.dispose();
        this.worktreePick?.abort();
        this.messages = webviewView.webview.onDidReceiveMessage(async (message: unknown) => {
            if (!isWebviewMessage(message)) {
                return;
            }
            switch (message.type) {
                case 'requestState':
                    await this.pushFullState().catch(() => undefined);
                    break;
                case 'selectWorktree':
                    if (typeof message.root === 'string' && message.root) {
                        await this.selectWorktree(message.root);
                    }
                    break;
                case 'selectBase':
                    if (typeof message.branch === 'string' && message.branch) {
                        this.stateGeneration++;
                        this._onDidSelectBranches.fire({
                            base: message.branch,
                            compare: this.compareBranch,
                        });
                        this.updateWebview();
                    }
                    break;
                case 'reviewUncommitted':
                    await vscode.commands.executeCommand('localPrReview.reviewUncommitted');
                    break;
                case 'reviewActiveBranch':
                    await vscode.commands.executeCommand('localPrReview.reviewActiveBranch');
                    break;
                case 'refreshBranches':
                    await this.postBranches().catch(error => {
                        if (this.view === webviewView) this.reportRefreshFailure('branches', error);
                    });
                    break;
                case 'refreshWorktrees':
                    await this.postWorktrees().catch(error => {
                        if (this.view === webviewView) this.reportRefreshFailure('worktrees', error);
                    });
                    break;
            }
        });
    }

    private async selectWorktree(root: string): Promise<void> {
        this.worktreePick?.abort();
        const pick = new AbortController();
        this.worktreePick = pick;
        try {
            const result = await vscode.commands.executeCommand('localPrReview.selectWorktree', root);
            if (!pick.signal.aborted && result !== 'applied') await this.postWorktrees(true, pick.signal);
        } catch (error: unknown) {
            if (!pick.signal.aborted) {
                this.reportRefreshFailure('worktrees', error);
                this.updateWebview();
            }
        } finally {
            if (this.worktreePick === pick) this.worktreePick = undefined;
        }
    }

    /** Returns false if a newer view state superseded this read. */
    private async pushFullState(): Promise<boolean> {
        const generation = ++this.stateGeneration;
        const branchGeneration = ++this.branchGeneration;
        const [branches, currentBranch, worktrees] = await Promise.allSettled([
            this.readBranches(),
            this.gitService.getCurrentBranch(),
            this.gitService.listWorktrees(),
        ]);
        if (generation !== this.stateGeneration) return false;
        const shown = this.displayedPlan?.();
        const saved = shown ? undefined : this.reviewRegistry.getActiveReview();
        const savedBase = shown?.kind === 'branch' ? shown.baseBranch : saved?.mode === 'branch' ? saved.baseBranch : undefined;
        const base = savedBase ?? (saved ? this.reviewRegistry.getPreferredBaseBranch() : undefined) ?? this.baseBranch;
        let inferred: string | undefined;
        // Stage the result until default inference finishes. A superseded retry
        // must not clear its availability flags without publishing the state.
        if (branches.status === 'fulfilled' && currentBranch.status === 'fulfilled' && worktrees.status === 'fulfilled'
            && branchGeneration === this.branchGeneration && (!base || (!branches.value.branches.includes(base) && !savedBase))) {
            inferred = branches.value.branches.length
                ? await this.defaultBase(branches.value.branches, currentBranch.value ?? '').catch(() => undefined) ?? ''
                : '';
        }
        if (generation !== this.stateGeneration) return false;
        this.setGitAvailability('checkout', currentBranch.status === 'fulfilled');
        this.setGitAvailability('worktrees', worktrees.status === 'fulfilled');
        this.worktrees = worktrees.status === 'fulfilled' ? worktrees.value : [];
        this.currentBranch = currentBranch.status === 'fulfilled' ? currentBranch.value ?? '' : '';
        if (shown?.kind === 'branch') {
            this.mode = 'branch';
            this.baseBranch = shown.baseBranch;
            this.inferredBase = false;
            this.compareBranch = shown.targetBranch;
        } else if (shown) {
            this.mode = 'uncommitted';
            this.compareBranch = shown.branch;
        } else if (saved) {
            this.applyReview(saved);
        }
        const ownsBranches = branchGeneration === this.branchGeneration;
        if (ownsBranches) {
            this.applyBranches(branches);
            if (inferred !== undefined) {
                this.baseBranch = inferred;
                this.inferredBase = true;
            }
        }
        await Promise.all([ownsBranches && this.publishBranches(), this.postWorktrees(false)]);
        if (generation !== this.stateGeneration) return false;
        this.updateWebview();
        return true;
    }

    private setGitAvailability(part: 'checkout' | 'branches' | 'worktrees', available: boolean): void {
        if (available) this.gitFailures.delete(part);
        else this.gitFailures.add(part);
    }

    private async readBranches(): Promise<BranchList> {
        try {
            return { branches: await this.gitService.getBranches(true), remotesUnavailable: false };
        } catch (error: unknown) {
            if (error instanceof RemoteBranchesUnavailableError) {
                return { branches: error.localBranches, remotesUnavailable: true };
            }
            throw error;
        }
    }

    /** Warn once per list failure streak. */
    private reportRefreshFailure(what: 'branches' | 'worktrees', error: unknown): void {
        if (!this.refreshFailuresReported.has(what)) {
            this.refreshFailuresReported.add(what);
            vscode.window.showWarningMessage(
                `Offline Review: could not refresh ${what}: ${errorMessage(error)}`
            );
        }
    }

    /** VS Code resolves false when it drops a message; only delivery ends an outage. */
    private notePublished(what: 'branches' | 'worktrees', posted: boolean | undefined): void {
        if (posted === true) {
            this.refreshFailuresReported.delete(what);
        }
    }

    private async publishBranches(): Promise<void> {
        const posted = await this.view?.webview.postMessage({ type: 'branches', branches: this.branches });
        if (!this.gitFailures.has('branches') && !this.remotesUnavailable) this.notePublished('branches', posted);
    }

    private applyBranches(result: PromiseSettledResult<BranchList>): void {
        this.setGitAvailability('branches', result.status === 'fulfilled');
        this.branches = result.status === 'fulfilled' ? result.value.branches : [];
        this.remotesUnavailable = result.status === 'fulfilled' && result.value.remotesUnavailable;
    }

    private async postBranches(): Promise<void> {
        const generation = ++this.branchGeneration;
        const [result] = await Promise.allSettled([this.readBranches()]);
        if (!this.view || generation !== this.branchGeneration) return;
        this.applyBranches(result);
        if (result.status === 'rejected') this.reportRefreshFailure('branches', result.reason);
        this.updateWebview(false);
        await this.publishBranches();
    }

    private async postWorktrees(refresh: boolean = true, signal?: AbortSignal): Promise<void> {
        if (refresh) {
            const generation = signal ? undefined : ++this.stateGeneration;
            const [result] = await Promise.allSettled([this.gitService.listWorktrees()]);
            if (signal?.aborted || (generation !== undefined && generation !== this.stateGeneration)) return;
            this.setGitAvailability('worktrees', result.status === 'fulfilled');
            this.worktrees = result.status === 'fulfilled' ? result.value : [];
            if (result.status === 'rejected') this.reportRefreshFailure('worktrees', result.reason);
            this.updateWebview(false);
        }
        let selectedRoot = this.gitService.getSelectedWorktreeRoot();
        if (!this.worktrees.some(worktree => worktree.root === selectedRoot)) {
            const local = this.worktrees.find(worktree => worktree.isLocal);
            if (local) {
                vscode.window.showErrorMessage(
                    `The selected Git worktree is no longer linked: ${selectedRoot}. Returning to Local.`
                );
                await this.gitService.selectWorktree(local.root, signal);
                selectedRoot = this.gitService.getSelectedWorktreeRoot();
            }
        }
        if (signal?.aborted) return;
        const posted = await this.view?.webview.postMessage({
            type: 'worktrees',
            worktrees: this.worktrees,
            selectedRoot,
        });
        if (!this.gitFailures.has('worktrees')) this.notePublished('worktrees', posted);
    }

    private async defaultBase(branches: string[], current: string): Promise<string | undefined> {
        const preferred = this.reviewRegistry.getPreferredBaseBranch();
        if (preferred && branches.includes(preferred)) {
            return preferred;
        }
        const primary = await this.gitService.getPrimaryBranch(branches, undefined, {
            allowUnavailable: false,
            localFallback: false,
            offline: true,
        });
        if (primary) {
            return primary;
        }
        // As in the review session: a local base yields to the upstream it
        // tracks when that ref is local, so opening the sidebar cannot save a
        // stale local main as the preferred base.
        const sole = await this.gitService.getSoleLocalBranch(current);
        const upstream = sole ? await this.gitService.getUpstreamBranch(sole).catch(() => undefined) : undefined;
        return upstream && upstream !== current && branches.includes(upstream) ? upstream : sole;
    }

    private updateWebview(includeBase = true): void {
        void this.view?.webview.postMessage({
            type: 'setState',
            ...(includeBase ? { base: this.baseBranch } : {}),
            compare: this.compareBranch,
            mode: this.mode,
            currentBranch: this.gitFailures.has('checkout') ? '' : this.currentBranch,
            gitUnavailable: this.gitFailures.size > 0,
            remotesUnavailable: this.remotesUnavailable,
            selectedWorktreeRoot: this.gitService.getSelectedWorktreeRoot(),
        });
    }

    getSourceBranch(): string { return this.inferredBase ? '' : this.baseBranch; }
    getTargetBranch(): string { return this.compareBranch; }
    getMode(): ReviewMode { return this.mode; }

    setTargetBranch(branch: string): void {
        this.stateGeneration++;
        this.compareBranch = branch;
        this.updateWebview();
    }

    setMode(mode: ReviewMode): void {
        this.stateGeneration++;
        this.mode = mode;
        this.updateWebview();
    }

    setReviewState(state: ReviewViewState): void {
        this.stateGeneration++;
        if (state.review) {
            this.applyReview(state.review);
        }
        if (state.base !== undefined) {
            this.baseBranch = state.base;
            this.inferredBase = false;
        }
        if (state.compare !== undefined) {
            this.compareBranch = state.compare;
        }
        if (state.mode) {
            this.mode = state.mode;
        }
        if (state.currentBranch !== undefined) {
            this.currentBranch = state.currentBranch;
        }
        this.updateWebview();
        if (this.gitFailures.size || this.remotesUnavailable) this.refreshIfUnavailable();
    }

    refresh(): void {
        this.pushFullState().catch(() => undefined);
    }

    refreshIfUnavailable(): void {
        if (!this.view) return;
        if (this.retrying) this.retryAgain = true;
        else if (this.gitFailures.size || this.remotesUnavailable) this.retryFullState();
    }

    private retryFullState(): void {
        this.retrying = true;
        void this.pushFullState().catch(() => true).then(published => {
            this.retrying = false;
            const again = this.retryAgain;
            this.retryAgain = false;
            if (this.view && (again || (!published && (this.gitFailures.size || this.remotesUnavailable)))) {
                this.retryFullState();
            }
        });
    }

    private applyReview(review: Review | undefined): void {
        if (!review) {
            return;
        }
        this.mode = review.mode;
        if (review.mode === 'branch') {
            this.baseBranch = review.baseBranch;
            this.inferredBase = false;
            this.compareBranch = review.targetBranch;
        } else {
            const preferred = this.reviewRegistry.getPreferredBaseBranch();
            if (preferred !== undefined) {
                this.baseBranch = preferred;
                this.inferredBase = false;
            }
            this.compareBranch = review.branch;
        }
    }

    dispose(): void {
        this.stateGeneration++;
        this.branchGeneration++;
        this.view = undefined;
        this.worktreePick?.abort();
        this.messages?.dispose();
        this._onDidSelectBranches.dispose();
    }

    private getHtml(webview: vscode.Webview): string {
        const nonce = getNonce();
        const media = (file: string): vscode.Uri =>
            webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', file));
        return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('branchSelector.css')}">
</head>
<body>
    <div class="worktree-field">
        <div class="field-label">Git worktree</div>
        <select class="worktree-select" id="worktreeSelect" aria-label="Git worktree"></select>
    </div>
    <div class="mode-label">Review mode</div>
    <div class="mode-btns">
        <button class="mode-btn" id="btnUncommitted" type="button">Uncommitted<span class="sub">HEAD vs working tree</span></button>
        <button class="mode-btn" id="btnActive" type="button">Active branch<span class="sub" id="activeSub">vs base</span></button>
    </div>
    <div class="field base-field" id="baseField">
        <div class="field-label">base branch</div>
        <div class="branch-input-wrapper">
            <input class="branch-input" id="baseInput" type="text" placeholder="Select base branch..." autocomplete="off" spellcheck="false" />
            <span class="dropdown-arrow">&#9662;</span><div class="dropdown" id="baseDropdown"></div>
        </div>
    </div>
    <div class="status" id="status" role="status"></div>
    <button id="retryGit" type="button" hidden>Retry</button>
    <script nonce="${nonce}" src="${media('branchSelector.js')}"></script>
</body>
</html>`;
    }
}

interface WebviewMessage {
    type: 'requestState' | 'selectWorktree' | 'selectBase' | 'reviewUncommitted'
        | 'reviewActiveBranch' | 'refreshBranches' | 'refreshWorktrees';
    branch?: unknown;
    root?: unknown;
}

function isWebviewMessage(value: unknown): value is WebviewMessage {
    return typeof value === 'object' && value !== null && 'type' in value
        && typeof (value as { type?: unknown }).type === 'string';
}

