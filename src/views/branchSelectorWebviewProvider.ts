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

export class BranchSelectorWebviewProvider implements vscode.WebviewViewProvider {
    /** Lists whose refresh failure has been reported since they last succeeded. */
    private readonly refreshFailuresReported = new Set<'branches' | 'worktrees'>();
    private readonly gitFailures = new Set<'checkout' | 'branches' | 'worktrees'>();
    private remotesUnavailable = false;
    private retrying = false;
    public static readonly viewType = 'localPrReview.branchSelector';

    private view: vscode.WebviewView | undefined;
    private messages: vscode.Disposable | undefined;
    private worktreePick: AbortController | undefined;
    private readonly _onDidSelectBranches = new vscode.EventEmitter<BranchSelection>();
    readonly onDidSelectBranches = this._onDidSelectBranches.event;

    private baseBranch: string;
    private compareBranch = '';
    private mode: ReviewMode;
    private currentBranch = '';
    private branches: string[] = [];
    private worktrees: GitWorktreeInfo[] = [];
    private stateGeneration = 0;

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

    private async pushFullState(): Promise<void> {
        const generation = ++this.stateGeneration;
        const [branches, currentBranch, worktrees] = await Promise.allSettled([
            this.readBranches(),
            this.gitService.getCurrentBranch(),
            this.gitService.listWorktrees(),
        ]);
        if (generation !== this.stateGeneration) {
            return;
        }
        this.setGitAvailability('branches', branches.status === 'fulfilled');
        this.setGitAvailability('checkout', currentBranch.status === 'fulfilled');
        this.setGitAvailability('worktrees', worktrees.status === 'fulfilled');
        this.branches = branches.status === 'fulfilled' ? branches.value.branches : [];
        this.remotesUnavailable = branches.status === 'fulfilled' && branches.value.remotesUnavailable;
        this.worktrees = worktrees.status === 'fulfilled' ? worktrees.value : [];
        this.currentBranch = currentBranch.status === 'fulfilled' ? currentBranch.value ?? '' : '';
        const shown = this.displayedPlan?.();
        if (shown?.kind === 'branch') {
            this.mode = 'branch';
            this.baseBranch = shown.baseBranch;
            this.compareBranch = shown.targetBranch;
        } else if (shown) {
            this.mode = 'uncommitted';
            this.compareBranch = shown.branch;
        }
        const saved = shown ? undefined : this.reviewRegistry.getActiveReview();
        if (saved) this.applyReview(saved);
        // Keep the saved base when the comparison has not loaded yet, even
        // when Git only has its fallback commit.
        const showsDeletedBase = shown?.kind === 'branch' || saved?.mode === 'branch';
        // Infer a local default only when the current branch can be excluded.
        if (this.gitFailures.size === 0
            && (!this.baseBranch || (!this.branches.includes(this.baseBranch) && !showsDeletedBase))) {
            const base = this.branches.length
                ? await this.defaultBase(this.branches, this.currentBranch).catch(() => undefined) ?? ''
                : '';
            if (generation !== this.stateGeneration) {
                return;
            }
            this.baseBranch = base;
        }
        await Promise.all([
            this.publishBranches(),
            this.postWorktrees(false),
        ]);
        if (generation === this.stateGeneration) {
            this.updateWebview();
        }
    }

    private setGitAvailability(part: 'checkout' | 'branches' | 'worktrees', available: boolean): void {
        if (available) this.gitFailures.delete(part);
        else this.gitFailures.add(part);
    }

    private async readBranches(): Promise<{ branches: string[]; remotesUnavailable: boolean }> {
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

    private async postBranches(): Promise<void> {
        const generation = this.stateGeneration;
        const listed = await Promise.allSettled([this.readBranches()]);
        if (generation !== this.stateGeneration) return;
        const [result] = listed;
        this.setGitAvailability('branches', result.status === 'fulfilled');
        this.branches = result.status === 'fulfilled' ? result.value.branches : [];
        this.remotesUnavailable = result.status === 'fulfilled' && result.value.remotesUnavailable;
        if (result.status === 'rejected') this.reportRefreshFailure('branches', result.reason);
        this.updateWebview();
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
            this.updateWebview();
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

    private updateWebview(): void {
        void this.view?.webview.postMessage({
            type: 'setState',
            base: this.baseBranch,
            compare: this.compareBranch,
            mode: this.mode,
            currentBranch: this.gitFailures.has('checkout') ? '' : this.currentBranch,
            gitUnavailable: this.gitFailures.size > 0,
            remotesUnavailable: this.remotesUnavailable,
            selectedWorktreeRoot: this.gitService.getSelectedWorktreeRoot(),
        });
    }

    getSourceBranch(): string { return this.baseBranch; }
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
    }

    refresh(): void {
        this.pushFullState().catch(() => undefined);
    }

    refreshIfUnavailable(): void {
        if (!this.view || this.retrying || (!this.gitFailures.size && !this.remotesUnavailable)) return;
        this.retrying = true;
        void this.pushFullState().catch(() => undefined).finally(() => { this.retrying = false; });
    }

    private applyReview(review: Review | undefined): void {
        if (!review) {
            return;
        }
        this.mode = review.mode;
        if (review.mode === 'branch') {
            this.baseBranch = review.baseBranch;
            this.compareBranch = review.targetBranch;
        } else {
            this.baseBranch = this.reviewRegistry.getPreferredBaseBranch() ?? this.baseBranch;
            this.compareBranch = review.branch;
        }
    }

    dispose(): void {
        this.stateGeneration++;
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

