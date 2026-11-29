import * as vscode from 'vscode';
import { BranchOutcomes, GitService, RemoteBranchesUnavailableError } from '../git/gitService';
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

type Outcome<T> = { status: 'success'; value: T } | { status: 'failed'; error: unknown };

type Component<T> = {
    ticket: number;
    status: 'not-loaded' | 'success' | 'failed';
    value?: T;
};

function component<T>(): Component<T> { return { ticket: 0, status: 'not-loaded' }; }

function accept<T>(component: Component<T>, ticket: number, outcome: Outcome<T>): boolean {
    if (component.ticket !== ticket) return false;
    component.status = outcome.status;
    if (outcome.status === 'success') component.value = outcome.value;
    return true;
}

export class BranchSelectorWebviewProvider implements vscode.WebviewViewProvider {
    /** Lists whose refresh failure has been reported since they last succeeded. */
    private readonly refreshFailuresReported = new Set<'branches' | 'worktrees'>();
    private readonly checkout = component<{ branch: string; notice: number }>();
    private readonly localBranches = component<string[]>();
    private readonly remoteBranches = component<string[]>();
    private readonly worktrees = component<GitWorktreeInfo[]>();
    private notice = 0;
    private servicedNotice = 0;
    private verificationNotice = 0;
    private fullRead: Promise<void> | undefined;
    private manualRetry: { promise: Promise<void>; resolve: () => void } | undefined;
    private readonly listReads = new Set<symbol>();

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
    private reviewBranch: string | undefined;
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
        this.invalidateComponents();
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
                    await this.requestFullState().catch(() => undefined);
                    break;
                case 'selectWorktree':
                    if (typeof message.root === 'string' && message.root) {
                        await this.selectWorktree(message.root);
                    }
                    break;
                case 'selectBase':
                    if (typeof message.branch === 'string' && message.branch) {
                        this.reviewRevision++;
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

    private recoveringFromFailure = false;

    private invalidateComponents(): void {
        for (const part of [this.checkout, this.localBranches, this.remoteBranches, this.worktrees]) part.ticket++;
        this.listReads.clear();
    }

    private get checkoutUnverified(): boolean {
        return (this.checkout.value?.notice ?? 0) < this.verificationNotice;
    }

    /**
     * What the view shows. An unverified checkout counts as unavailable only
     * while recovering from a failure, so a re-check in a healthy repository
     * keeps showing the last value instead of flashing an outage.
     */
    private displayedUnavailable(): boolean {
        const failed = [this.checkout, this.localBranches, this.worktrees].some(part => part.status === 'failed');
        if (failed) this.recoveringFromFailure = true;
        else if (!this.checkoutUnverified) this.recoveringFromFailure = false;
        return failed || (this.checkoutUnverified && this.recoveringFromFailure);
    }

    private get gitUnavailable(): boolean {
        return this.checkoutUnverified || [this.checkout, this.localBranches, this.worktrees].some(part => part.status === 'failed');
    }

    private requestFullState(): Promise<void> {
        if (!this.fullRead) return this.startFullRead();
        if (!this.manualRetry) {
            let resolve!: () => void;
            const promise = new Promise<void>(done => { resolve = done; });
            this.manualRetry = { promise, resolve };
        }
        return this.manualRetry.promise;
    }

    private startFullRead(): Promise<void> {
        this.servicedNotice = this.notice;
        const read = this.pushFullState();
        this.fullRead = read;
        const finish = () => {
            this.fullRead = undefined;
            const manual = this.manualRetry;
            this.manualRetry = undefined;
            if (manual && this.view) void this.startFullRead().then(manual.resolve, manual.resolve);
            else this.recoverSince(this.servicedNotice);
        };
        void read.then(finish, finish);
        return read;
    }

    private recoverSince(started: number): void {
        if (!this.view || this.fullRead || this.notice <= this.servicedNotice) return;
        if (this.checkoutUnverified || (this.notice > started && (this.gitUnavailable || this.remoteBranches.status === 'failed'))) {
            void this.startFullRead().catch(() => undefined);
        }
    }

    private async pushFullState(): Promise<void> {
        const checkoutTicket = ++this.checkout.ticket;
        // Read the checkout after the lists, including any fallback to Local.
        // Notices during a slow list query are covered by this checkout read.
        await Promise.allSettled([this.postBranches(false), this.postWorktrees(undefined, false)]);
        if (checkoutTicket !== this.checkout.ticket) return;
        const started = this.notice;
        const [current] = await Promise.allSettled([this.gitService.getCurrentBranch()]);
        if (!accept(this.checkout, checkoutTicket, current.status === 'fulfilled'
            ? { status: 'success', value: { branch: current.value ?? '', notice: started } }
            : { status: 'failed', error: current.reason })) return;
        if (current.status === 'fulfilled') {
            if (started < this.notice) this.verificationNotice = this.notice;
            else this.reviewBranch = undefined;
        }
        this.updateWebview();
        await this.inferDisplayedBase();
    }

    private async readBranches(): Promise<BranchOutcomes> {
        try {
            return await this.gitService.getBranches(true, { outcomes: true });
        } catch (error: unknown) {
            if (error instanceof RemoteBranchesUnavailableError) {
                return { local: { status: 'success', value: error.localBranches }, remote: { status: 'failed', error: error.cause } };
            }
            return { local: { status: 'failed', error }, remote: { status: 'not-attempted' } };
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

    private get branches(): string[] {
        const remote = this.remoteBranches.status === 'success' ? this.remoteBranches.value ?? [] : [];
        return [...new Set([...(this.localBranches.value ?? []), ...remote])];
    }

    private async withListRead(action: () => Promise<void>): Promise<void> {
        const started = this.notice;
        const read = Symbol();
        this.listReads.add(read);
        try {
            await action();
        } finally {
            this.listReads.delete(read);
            this.recoverSince(started);
        }
    }

    private postBranches(partial = true): Promise<void> {
        return this.withListRead(async () => {
            const localTicket = ++this.localBranches.ticket;
            const remoteTicket = ++this.remoteBranches.ticket;
            const { local, remote } = await this.readBranches();
            const acceptedLocal = accept(this.localBranches, localTicket, local);
            const acceptedRemote = remote.status !== 'not-attempted' && accept(this.remoteBranches, remoteTicket, remote);
            if (!acceptedLocal && !acceptedRemote) return;
            if (partial && local.status === 'failed') this.reportRefreshFailure('branches', local.error);
            this.updateWebview();
            const posted = await this.view?.webview.postMessage({ type: 'branches', branches: this.branches });
            if (localTicket === this.localBranches.ticket && remoteTicket === this.remoteBranches.ticket
                && local.status === 'success' && remote.status === 'success') this.notePublished('branches', posted);
            if (partial) await this.inferDisplayedBase();
        });
    }

    private postWorktrees(signal?: AbortSignal, partial = true): Promise<void> {
        return this.withListRead(async () => {
            const ticket = ++this.worktrees.ticket;
            const [result] = await Promise.allSettled([this.gitService.listWorktrees()]);
            if (signal?.aborted || !accept(this.worktrees, ticket, result.status === 'fulfilled'
                ? { status: 'success', value: result.value } : { status: 'failed', error: result.reason })) return;
            if (partial && result.status === 'rejected') this.reportRefreshFailure('worktrees', result.reason);
            this.updateWebview();
            const worktrees = this.worktrees.value ?? [];
            let selectedRoot = this.gitService.getSelectedWorktreeRoot();
            if (result.status === 'fulfilled' && !worktrees.some(worktree => worktree.root === selectedRoot)) {
                const local = worktrees.find(worktree => worktree.isLocal);
                if (local) {
                    vscode.window.showErrorMessage(
                        `The selected Git worktree is no longer linked: ${selectedRoot}. Returning to Local.`
                    );
                    await this.gitService.selectWorktree(local.root, signal);
                    selectedRoot = this.gitService.getSelectedWorktreeRoot();
                }
            }
            if (signal?.aborted || this.worktrees.ticket !== ticket) return;
            const posted = await this.view?.webview.postMessage({ type: 'worktrees', worktrees, selectedRoot });
            if (this.worktrees.ticket === ticket && result.status === 'fulfilled') this.notePublished('worktrees', posted);
        });
    }

    private inferBase(branches: string[], current: string, shown?: DiffPlan, saved?: Review): Promise<string | undefined> | undefined {
        const savedBase = shown?.kind === 'branch' ? shown.baseBranch : saved?.mode === 'branch' ? saved.baseBranch : undefined;
        const base = savedBase ?? (saved ? this.reviewRegistry.getPreferredBaseBranch() : undefined) ?? this.baseBranch;
        if (base && (savedBase || branches.includes(base))) return undefined;
        if (!branches.length) return Promise.resolve('');
        return this.defaultBase(branches, current).then(inferred => inferred ?? '', () => '');
    }

    private async inferDisplayedBase(): Promise<void> {
        const parts = [this.checkout, this.localBranches, this.remoteBranches];
        if (this.checkoutUnverified || parts.some(part => part.status !== 'success')) return;
        const values = parts.map(part => part.value);
        const revision = this.reviewRevision;
        const shown = this.displayedPlan?.();
        const base = await this.inferBase(this.branches, this.checkout.value?.branch ?? '', shown,
            shown ? undefined : this.reviewRegistry.getActiveReview());
        if (base === undefined || !this.view || this.checkoutUnverified || revision !== this.reviewRevision
            || parts.some((part, index) => part.value !== values[index] || part.status !== 'success')) return;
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
        const alternatives = this.localBranches.value?.filter(branch => branch !== current) ?? [];
        const sole = alternatives.length === 1 ? alternatives[0] : undefined;
        const upstream = sole ? await this.gitService.getUpstreamBranch(sole).catch(() => undefined) : undefined;
        return upstream && upstream !== current && branches.includes(upstream) ? upstream : sole;
    }

    private updateWebview(): void {
        void this.view?.webview.postMessage({
            type: 'setState',
            base: this.baseBranch,
            compare: this.compareBranch,
            mode: this.mode,
            currentBranch: this.checkout.status === 'failed' ? '' : this.reviewBranch ?? this.checkout.value?.branch ?? '',
            gitUnavailable: this.displayedUnavailable(),
            remotesUnavailable: this.remoteBranches.status === 'failed',
            selectedWorktreeRoot: this.gitService.getSelectedWorktreeRoot(),
        });
    }

    getSourceBranch(): string { return this.inferredBase ? '' : this.baseBranch; }
    getTargetBranch(): string { return this.compareBranch; }
    getMode(): ReviewMode { return this.mode; }

    setTargetBranch(branch: string): void {
        this.reviewRevision++;
        this.compareBranch = branch;
        this.updateWebview();
    }

    setMode(mode: ReviewMode): void {
        this.reviewRevision++;
        this.mode = mode;
        this.updateWebview();
    }

    setReviewState(state: ReviewViewState): void {
        this.reviewRevision++;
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
            this.reviewBranch = state.currentBranch;
        }
        this.refreshIfUnavailable();
        this.updateWebview();
    }

    refresh(): void {
        void this.requestFullState().catch(() => undefined);
    }

    refreshIfUnavailable(): void {
        this.notice++;
        if (this.fullRead || this.gitUnavailable || this.remoteBranches.status === 'failed') {
            this.verificationNotice = this.notice;
            if (this.checkout.status === 'success') this.updateWebview();
        }
        if (!this.listReads.size) this.recoverSince(this.notice - 1);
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
        this.invalidateComponents();
        this.view = undefined;
        this.manualRetry?.resolve();
        this.manualRetry = undefined;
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

