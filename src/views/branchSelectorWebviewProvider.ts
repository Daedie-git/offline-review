import * as vscode from 'vscode';
import { GitService } from '../git/gitService';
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

/** The current branch could not be read (Git unavailable), as opposed to detached. */
const LABEL_UNAVAILABLE = Symbol('label unavailable');

export class BranchSelectorWebviewProvider implements vscode.WebviewViewProvider {
    /** Lists whose refresh failure has been reported since they last succeeded. */
    private readonly refreshFailuresReported = new Set<'branches' | 'worktrees'>();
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
                    // Best-effort, like refresh(): Git may be unavailable.
                    await this.pushFullState().catch(() => this.updateWebview());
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
        const [branches, currentBranch, worktrees] = await Promise.all([
            this.gitService.getBranches(true),
            this.gitService.getCurrentBranch().catch(() => LABEL_UNAVAILABLE),
            this.gitService.listWorktrees(),
        ]);
        if (generation !== this.stateGeneration) {
            return;
        }
        this.branches = branches;
        this.worktrees = worktrees;
        const labelUnavailable = currentBranch === LABEL_UNAVAILABLE;
        this.currentBranch = typeof currentBranch === 'string' ? currentBranch : '';
        const shown = this.displayedPlan?.();
        if (shown?.kind === 'branch') {
            this.mode = 'branch';
            this.baseBranch = shown.baseBranch;
            this.compareBranch = shown.targetBranch;
        } else if (shown) {
            this.mode = 'uncommitted';
            this.compareBranch = shown.branch;
        }
        const active = this.displayedPlan ? undefined : this.reviewRegistry.getActiveReview();
        // Use the displayed plan, not a possibly unpublished registry choice.
        const showsDeletedBase = shown?.kind === 'branch'
            || (active?.mode === 'branch' && active.baseBranch === this.baseBranch);
        // Inferring a default base needs the current branch (to exclude it);
        // without it, show the lists but infer and persist nothing.
        if (!labelUnavailable
            && (!this.baseBranch || (!this.branches.includes(this.baseBranch) && !showsDeletedBase))) {
            const base = await this.defaultBase(this.branches, this.currentBranch) ?? '';
            if (generation !== this.stateGeneration) {
                return;
            }
            this.baseBranch = base;
            if (base) {
                this.reviewRegistry.setPreferredBaseBranch(base);
            }
        }
        await Promise.all([
            this.view?.webview.postMessage({ type: 'branches', branches: this.branches })
                .then(posted => { this.notePublished('branches', posted); return posted; }),
            this.postWorktrees(false),
        ]);
        if (generation === this.stateGeneration) {
            this.updateWebview();
        }
    }

    /** A failed list refresh keeps the last list and says so (once per failure streak). */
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

    private async postBranches(): Promise<void> {
        this.branches = await this.gitService.getBranches(true);
        this.notePublished('branches',
            await this.view?.webview.postMessage({ type: 'branches', branches: this.branches }));
    }

    private async postWorktrees(refresh: boolean = true, signal?: AbortSignal): Promise<void> {
        if (refresh) {
            const generation = signal ? undefined : ++this.stateGeneration;
            const worktrees = await this.gitService.listWorktrees();
            if (signal?.aborted || (generation !== undefined && generation !== this.stateGeneration)) {
                return;
            }
            this.worktrees = worktrees;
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
        this.notePublished('worktrees', await this.view?.webview.postMessage({
            type: 'worktrees',
            worktrees: this.worktrees,
            selectedRoot,
        }));
    }

    private async defaultBase(branches: string[], current: string): Promise<string | undefined> {
        const preferred = this.reviewRegistry.getPreferredBaseBranch();
        if (preferred && branches.includes(preferred)) {
            return preferred;
        }
        const primary = await this.gitService.getPrimaryBranch(branches, undefined, {
            allowUnavailable: false,
            localFallback: false,
        });
        if (primary) {
            return primary;
        }
        // As in the review session: a local base yields to the upstream it
        // tracks when that ref is local, so opening the sidebar cannot save a
        // stale local main as the preferred base.
        const sole = await this.gitService.getSoleLocalBranch(current);
        const upstream = sole ? await this.gitService.getUpstreamBranch(sole) : undefined;
        return upstream && upstream !== current && branches.includes(upstream) ? upstream : sole;
    }

    private updateWebview(): void {
        void this.view?.webview.postMessage({
            type: 'setState',
            base: this.baseBranch,
            compare: this.compareBranch,
            mode: this.mode,
            currentBranch: this.currentBranch,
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
        // Best-effort: a selector that cannot list branches right now (Git
        // unavailable) keeps its last state; the next refresh retries.
        this.pushFullState().catch(() => undefined);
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
    <div class="status" id="status"></div>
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

