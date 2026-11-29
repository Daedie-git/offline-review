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
exports.BranchSelectorWebviewProvider = void 0;
const vscode = __importStar(require("vscode"));
const webviewNonce_1 = require("./webviewNonce");
const guards_1 = require("../util/guards");
class BranchSelectorWebviewProvider {
    constructor(extensionUri, gitService, reviewRegistry) {
        this.extensionUri = extensionUri;
        this.gitService = gitService;
        this.reviewRegistry = reviewRegistry;
        this.refreshFailureReported = false;
        this._onDidSelectBranches = new vscode.EventEmitter();
        this.onDidSelectBranches = this._onDidSelectBranches.event;
        this.compareBranch = '';
        this.currentBranch = '';
        this.branches = [];
        this.worktrees = [];
        this.stateGeneration = 0;
        this.baseBranch = reviewRegistry.getPreferredBaseBranch() ?? '';
        this.mode = reviewRegistry.getActiveMode();
        this.applyReview(reviewRegistry.getActiveReview());
    }
    resolveWebviewView(webviewView, _context, _token) {
        this.view = webviewView;
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
        };
        webviewView.webview.html = this.getHtml(webviewView.webview);
        webviewView.webview.onDidReceiveMessage(async (message) => {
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
                        try {
                            await this.gitService.selectWorktree(message.root);
                        }
                        catch (error) {
                            vscode.window.showErrorMessage(`Could not select Git worktree: ${(0, guards_1.errorMessage)(error)}`);
                        }
                        await this.pushFullState();
                    }
                    break;
                case 'selectBase':
                    if (typeof message.branch === 'string' && message.branch) {
                        this.stateGeneration++;
                        this.baseBranch = message.branch;
                        this.reviewRegistry.setPreferredBaseBranch(message.branch);
                        this._onDidSelectBranches.fire({
                            base: this.baseBranch,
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
                    await this.postBranches().catch(error => this.reportRefreshFailure('branches', error));
                    break;
                case 'refreshWorktrees':
                    await this.postWorktrees().catch(error => this.reportRefreshFailure('worktrees', error));
                    break;
            }
        });
    }
    async pushFullState() {
        const generation = ++this.stateGeneration;
        const [branches, currentBranch, worktrees] = await Promise.all([
            this.gitService.getBranches(true),
            this.gitService.getCurrentBranch(),
            this.gitService.listWorktrees(),
        ]);
        if (generation !== this.stateGeneration) {
            return;
        }
        this.branches = branches;
        this.worktrees = worktrees;
        this.currentBranch = currentBranch ?? '';
        const active = this.reviewRegistry.getActiveReview();
        // A saved review may still compare against a deleted base (its
        // fallback commit): keep describing it rather than relabel it.
        const showsDeletedBase = active?.mode === 'branch' && active.baseBranch === this.baseBranch;
        if (!this.baseBranch || (!this.branches.includes(this.baseBranch) && !showsDeletedBase)) {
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
            this.view?.webview.postMessage({ type: 'branches', branches: this.branches }),
            this.postWorktrees(false),
        ]);
        if (generation === this.stateGeneration) {
            this.updateWebview();
        }
    }
    /** A failed list refresh keeps the last list and says so (once per failure streak). */
    reportRefreshFailure(what, error) {
        if (!this.refreshFailureReported) {
            this.refreshFailureReported = true;
            vscode.window.showWarningMessage(`Offline Review: could not refresh ${what}: ${(0, guards_1.errorMessage)(error)}`);
        }
    }
    async postBranches() {
        this.branches = await this.gitService.getBranches(true);
        this.refreshFailureReported = false;
        await this.view?.webview.postMessage({ type: 'branches', branches: this.branches });
    }
    async postWorktrees(refresh = true) {
        if (refresh) {
            const generation = ++this.stateGeneration;
            const worktrees = await this.gitService.listWorktrees();
            if (generation !== this.stateGeneration) {
                return;
            }
            this.worktrees = worktrees;
        }
        let selectedRoot = this.gitService.getSelectedWorktreeRoot();
        if (!this.worktrees.some(worktree => worktree.root === selectedRoot)) {
            const local = this.worktrees.find(worktree => worktree.isLocal);
            if (local) {
                vscode.window.showErrorMessage(`The selected Git worktree is no longer linked: ${selectedRoot}. Returning to Local.`);
                await this.gitService.selectWorktree(local.root);
                selectedRoot = this.gitService.getSelectedWorktreeRoot();
            }
        }
        await this.view?.webview.postMessage({
            type: 'worktrees',
            worktrees: this.worktrees,
            selectedRoot,
        });
    }
    async defaultBase(branches, current) {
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
    updateWebview() {
        void this.view?.webview.postMessage({
            type: 'setState',
            base: this.baseBranch,
            compare: this.compareBranch,
            mode: this.mode,
            currentBranch: this.currentBranch,
            selectedWorktreeRoot: this.gitService.getSelectedWorktreeRoot(),
        });
    }
    getSourceBranch() { return this.baseBranch; }
    getTargetBranch() { return this.compareBranch; }
    getMode() { return this.mode; }
    setSourceBranch(branch) {
        this.stateGeneration++;
        this.baseBranch = branch;
        this.updateWebview();
    }
    setTargetBranch(branch) {
        this.stateGeneration++;
        this.compareBranch = branch;
        this.updateWebview();
    }
    setMode(mode) {
        this.stateGeneration++;
        this.mode = mode;
        this.updateWebview();
    }
    setReviewState(state) {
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
    refresh() {
        this.applyReview(this.reviewRegistry.getActiveReview());
        // Best-effort: a selector that cannot list branches right now (Git
        // unavailable) keeps its last state; the next refresh retries.
        this.pushFullState().catch(() => undefined);
    }
    applyReview(review) {
        if (!review) {
            return;
        }
        this.mode = review.mode;
        if (review.mode === 'branch') {
            this.baseBranch = review.baseBranch;
            this.compareBranch = review.targetBranch;
        }
        else {
            this.baseBranch = this.reviewRegistry.getPreferredBaseBranch() ?? this.baseBranch;
            this.compareBranch = review.branch;
        }
    }
    dispose() {
        this._onDidSelectBranches.dispose();
    }
    getHtml(webview) {
        const nonce = (0, webviewNonce_1.getNonce)();
        const media = (file) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', file));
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
exports.BranchSelectorWebviewProvider = BranchSelectorWebviewProvider;
BranchSelectorWebviewProvider.viewType = 'localPrReview.branchSelector';
function isWebviewMessage(value) {
    return typeof value === 'object' && value !== null && 'type' in value
        && typeof value.type === 'string';
}
