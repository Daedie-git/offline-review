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

type ReadScope = 'full' | 'branches' | 'worktrees';

interface SelectorRead {
    readonly scope: ReadScope;
    readonly followUp: boolean;
    noticed: boolean;
}

export class BranchSelectorWebviewProvider implements vscode.WebviewViewProvider {
    /** Lists whose refresh failure has been reported since they last succeeded. */
    private readonly refreshFailuresReported = new Set<'branches' | 'worktrees'>();
    private readonly gitFailures = new Set<'checkout' | 'branches' | 'worktrees'>();
    private remotesUnavailable = false;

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
    private checkoutKnown = false;
    private branches: string[] = [];
    private worktrees: GitWorktreeInfo[] = [];
    // The full ticket also owns each list until a newer read of that list starts.
    private readonly reads = new Map<ReadScope, SelectorRead>();
    private reviewRevision = 0;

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
        this.reads.clear();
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
                        const interrupted = this.advance();
                        this._onDidSelectBranches.fire({
                            base: message.branch,
                            compare: this.compareBranch,
                        });
                        this.updateWebview();
                        if (interrupted) this.refreshIfUnavailable();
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
            if (!pick.signal.aborted && result !== 'applied') await this.postWorktrees(pick.signal);
        } catch (error: unknown) {
            if (!pick.signal.aborted) {
                this.reportRefreshFailure('worktrees', error);
                this.updateWebview();
            }
        } finally {
            if (this.worktreePick === pick) this.worktreePick = undefined;
        }
    }

    private advance(): boolean {
        // Full state includes the displayed review; raw list reads do not.
        this.reviewRevision++;
        const full = this.reads.get('full');
        if (full) this.releaseRead(full);
        return full !== undefined;
    }

    private beginRead(scope: ReadScope, followUp = false): SelectorRead {
        const read = { scope, followUp, noticed: false };
        if (scope === 'full') {
            this.reads.clear();
            this.reads.set('branches', read);
            this.reads.set('worktrees', read);
        } else {
            const previous = this.reads.get(scope);
            if (previous?.scope === scope) read.noticed = previous.noticed;
        }
        this.reads.set(scope, read);
        return read;
    }

    private releaseRead(read: SelectorRead): void {
        for (const [scope, owner] of this.reads) if (owner === read) this.reads.delete(scope);
    }

    private finishRead(read: SelectorRead): void {
        if (this.reads.get(read.scope) !== read) return;
        this.releaseRead(read);
        // A notice can invalidate a successful recovery snapshot too. Only a
        // full read spends the follow-up budget; a list read just hands it off.
        if (read.noticed && !read.followUp) {
            void this.pushFullState(read.scope === 'full').catch(() => undefined);
        }
    }

    private async pushFullState(followUp = false): Promise<void> {
        const read = this.beginRead('full', followUp);
        try {
            const [branches, currentBranch, worktrees] = await Promise.allSettled([
                this.readBranches(),
                this.gitService.getCurrentBranch(),
                this.gitService.listWorktrees(),
            ]);
            if (this.reads.get('full') !== read) return;
            const shown = this.displayedPlan?.();
            const saved = shown ? undefined : this.reviewRegistry.getActiveReview();
            this.setGitAvailability('checkout', currentBranch.status === 'fulfilled');
            this.setGitAvailability('worktrees', worktrees.status === 'fulfilled');
            if (this.reads.get('worktrees') === read) this.worktrees = worktrees.status === 'fulfilled' ? worktrees.value : [];
            this.checkoutKnown = currentBranch.status === 'fulfilled';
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
            this.setGitAvailability('branches', branches.status === 'fulfilled');
            this.remotesUnavailable = branches.status === 'fulfilled' && branches.value.remotesUnavailable;
            const ownsBranches = this.reads.get('branches') === read;
            if (ownsBranches) this.branches = branches.status === 'fulfilled' ? branches.value.branches : [];
            this.updateWebview();
            await Promise.all([
                ownsBranches && this.publishBranches(read, branches.status === 'fulfilled' && !branches.value.remotesUnavailable),
                this.publishWorktrees(read, worktrees.status === 'fulfilled'),
                this.inferDisplayedBase(read),
            ]);
        } finally {
            this.finishRead(read);
        }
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

    private async publishBranches(read: SelectorRead, available: boolean): Promise<void> {
        if (this.reads.get('branches') !== read) return;
        const posted = await this.view?.webview.postMessage({ type: 'branches', branches: this.branches });
        if (this.reads.get('branches') === read && available) this.notePublished('branches', posted);
    }

    private async postBranches(): Promise<void> {
        const read = this.beginRead('branches');
        try {
            const [result] = await Promise.allSettled([this.readBranches()]);
            if (this.reads.get('branches') !== read) return;
            if (result.status === 'rejected') {
                this.reportRefreshFailure('branches', result.reason);
                return;
            }
            this.branches = result.value.branches;
            await Promise.all([this.publishBranches(read, !result.value.remotesUnavailable), this.inferDisplayedBase(read)]);
        } finally {
            this.finishRead(read);
        }
    }

    private async postWorktrees(signal?: AbortSignal): Promise<void> {
        const read = this.beginRead('worktrees');
        try {
            const [result] = await Promise.allSettled([this.gitService.listWorktrees()]);
            if (signal?.aborted || this.reads.get('worktrees') !== read) return;
            if (result.status === 'rejected') {
                this.reportRefreshFailure('worktrees', result.reason);
                return;
            }
            this.worktrees = result.value;
            await this.publishWorktrees(read, true, signal);
        } finally {
            this.finishRead(read);
        }
    }

    private async publishWorktrees(read: SelectorRead, available: boolean, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted || this.reads.get('worktrees') !== read) return;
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
        if (signal?.aborted || this.reads.get('worktrees') !== read) return;
        const posted = await this.view?.webview.postMessage({
            type: 'worktrees',
            worktrees: this.worktrees,
            selectedRoot,
        });
        if (this.reads.get('worktrees') === read && available) this.notePublished('worktrees', posted);
    }

    private inferBase(branches: string[], current: string, shown?: DiffPlan, saved?: Review): Promise<string | undefined> | undefined {
        const savedBase = shown?.kind === 'branch' ? shown.baseBranch : saved?.mode === 'branch' ? saved.baseBranch : undefined;
        const base = savedBase ?? (saved ? this.reviewRegistry.getPreferredBaseBranch() : undefined) ?? this.baseBranch;
        if (base && (savedBase || branches.includes(base))) return undefined;
        if (!branches.length) return Promise.resolve('');
        return this.defaultBase(branches, current).then(inferred => inferred ?? '', () => '');
    }

    private async inferDisplayedBase(read: SelectorRead): Promise<void> {
        if (!this.checkoutKnown) return;
        const revision = this.reviewRevision;
        const { branches, currentBranch } = this;
        const shown = this.displayedPlan?.();
        const base = await this.inferBase(branches, currentBranch, shown, shown ? undefined : this.reviewRegistry.getActiveReview());
        if (base === undefined || this.reads.get(read.scope) !== read
            || revision !== this.reviewRevision || branches !== this.branches || currentBranch !== this.currentBranch) return;
        this.baseBranch = base;
        this.inferredBase = true;
        this.updateWebview();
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

    getSourceBranch(): string { return this.inferredBase ? '' : this.baseBranch; }
    getTargetBranch(): string { return this.compareBranch; }
    getMode(): ReviewMode { return this.mode; }

    setTargetBranch(branch: string): void {
        const interrupted = this.advance();
        this.compareBranch = branch;
        this.updateWebview();
        if (interrupted) this.refreshIfUnavailable();
    }

    setMode(mode: ReviewMode): void {
        const interrupted = this.advance();
        this.mode = mode;
        this.updateWebview();
        if (interrupted) this.refreshIfUnavailable();
    }

    setReviewState(state: ReviewViewState): void {
        this.advance();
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
        this.refreshIfUnavailable();
    }

    refresh(): void {
        this.pushFullState().catch(() => undefined);
    }

    refreshIfUnavailable(): void {
        if (!this.view || (!this.gitFailures.size && !this.remotesUnavailable)) return;
        const read = this.reads.get('full') ?? this.reads.get('branches') ?? this.reads.get('worktrees');
        if (read) read.noticed = true;
        else this.refresh();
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
        this.reads.clear();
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

