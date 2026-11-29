'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { after, test } = require('node:test');
const { installVscodeMock, vscode } = require('./helpers/vscodeMock');

const projectRoot = path.resolve(__dirname, '..');
const compiledRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-review-bugmd-'));
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'),
    '-p', projectRoot, '--outDir', compiledRoot, '--declaration', 'false', '--sourceMap', 'false',
], { cwd: projectRoot, stdio: 'pipe' });
const built = relative => require(path.join(compiledRoot, relative));
after(() => fs.rmSync(compiledRoot, { recursive: true, force: true }));

test('CF-01: a nested changed file reports its folder as parent', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-review-cf01-'));
    installVscodeMock(workspace);
    const head = 'a'.repeat(40);
    const planId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const { ReviewRegistry } = built('services/reviewRegistry');
    const { StorageService } = built('storage/storageService');
    const { ChangedFilesProvider, FileChangeItem, FolderItem } = built('views/changedFilesProvider');
    const { getFileDiffUris } = built('git/gitService');
    const registry = new ReviewRegistry({ async getCommitHash() { return head; } }, workspace);
    const review = await registry.createUncommittedReview('feature', false);
    const provider = new ChangedFilesProvider({
        async getChangedFiles() {
            return [
                { status: 'modified', filePath: 'src/nested/file.ts' },
                { status: 'modified', filePath: 'root.ts' },
            ];
        },
        async getCommitsForDiff() { return []; },
        getFileDiffUris,
    }, new StorageService(registry), registry);
    const plan = {
        kind: 'worktree', reviewId: review.id, worktreeRoot: workspace, branch: 'feature',
        headCommit: head, planId, left: { kind: 'git', ref: head },
        right: { kind: 'worktree', reviewId: review.id, headCommit: head, planId, worktreeRoot: workspace },
    };
    assert.equal(await provider.refresh(plan), true);
    const [filesSection] = provider.getChildren();
    const entries = provider.getChildren(filesSection);
    const folder = entries.find(entry => entry instanceof FolderItem);
    const nested = provider.getChildren(folder)[0];
    const rootFile = entries.find(entry => entry instanceof FileChangeItem);
    assert.equal(provider.getParent(nested), folder);
    assert.equal(provider.getParent(folder), filesSection);
    assert.equal(provider.getParent(rootFile), filesSection);
    provider.dispose();
    registry.dispose();
    fs.rmSync(workspace, { recursive: true, force: true });
});

test('FD-02: a comment badge never exceeds two characters', () => {
    installVscodeMock('/tmp/offline-review-fd02');
    const { ReviewFileDecorationProvider } = built('decorations/fileDecorationProvider');
    const projections = Array.from({ length: 150 }, () => ({
        thread: { filePath: 'a.ts', state: 'unresolved' }, status: 'current', anchorStatus: 'current',
    }));
    const provider = new ReviewFileDecorationProvider({}, {
        getSelectedWorktreeRoot: () => '/tmp/offline-review-fd02',
    }, {
        getAppliedState: () => ({ plan: { worktreeRoot: '/tmp/offline-review-fd02' }, projections }),
    });
    provider.getUnresolvedCount = () => 150;
    const decoration = provider.provideFileDecoration(vscode.Uri.file('/tmp/offline-review-fd02/a.ts'));
    assert.ok(decoration.badge.length <= 2, `badge "${decoration.badge}"`);
    assert.match(decoration.tooltip, /150 unresolved/);
});

test('WV-06: a failed branch refresh in the selector is reported once, not thrown', async () => {
    installVscodeMock('/tmp/offline-review-wv06');
    const { BranchSelectorWebviewProvider } = built('views/branchSelectorWebviewProvider');
    const warnings = [];
    const originalWarning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = async message => { warnings.push(message); };
    let handler;
    const provider = new BranchSelectorWebviewProvider(vscode.Uri.file(projectRoot), {
        getBranches: async () => { throw new Error('git unavailable'); },
        getSelectedWorktreeRoot: () => '/tmp/offline-review-wv06',
    }, { getPreferredBaseBranch: () => undefined, getActiveMode: () => 'branch', getActiveReview: () => undefined });
    provider.resolveWebviewView({
        webview: {
            options: {}, cspSource: 'vscode-resource:',
            asWebviewUri: uri => uri,
            onDidReceiveMessage: callback => { handler = callback; return { dispose() {} }; },
            postMessage: async () => true,
        },
    }, {}, {});
    try {
        await handler({ type: 'refreshBranches' });
        await handler({ type: 'refreshBranches' });
    } finally {
        vscode.window.showWarningMessage = originalWarning;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not refresh branches: git unavailable/);
});

test('WV-06: branch and worktree failures are reported per list, once per outage', async () => {
    installVscodeMock('/tmp/offline-review-wv06-lists');
    const { BranchSelectorWebviewProvider } = built('views/branchSelectorWebviewProvider');
    const warnings = [];
    const originalWarning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = async message => { warnings.push(message); };
    let worktreesUp = false;
    let handler;
    const local = { root: '/tmp/offline-review-wv06-lists', isLocal: true, branch: 'main' };
    const provider = new BranchSelectorWebviewProvider(vscode.Uri.file(projectRoot), {
        getBranches: async () => ({ local: { status: 'success', value: ['main'] }, remote: { status: 'success', value: [] } }),
        listWorktrees: async () => {
            if (!worktreesUp) { throw new Error('git unavailable'); }
            return [local];
        },
        getSelectedWorktreeRoot: () => local.root,
    }, { getPreferredBaseBranch: () => undefined, getActiveMode: () => 'branch', getActiveReview: () => undefined });
    provider.resolveWebviewView({
        webview: {
            options: {}, cspSource: 'vscode-resource:', asWebviewUri: uri => uri,
            onDidReceiveMessage: callback => { handler = callback; return { dispose() {} }; },
            postMessage: async () => true,
        },
    }, {}, {});
    const counts = [];
    try {
        await handler({ type: 'refreshWorktrees' }); // outage 1: warn
        counts.push(warnings.length);
        await handler({ type: 'refreshBranches' }); // a branch success does not reset worktrees
        counts.push(warnings.length);
        await handler({ type: 'refreshWorktrees' }); // still outage 1: no new warning
        counts.push(warnings.length);
        worktreesUp = true;
        await handler({ type: 'refreshWorktrees' }); // recovered
        counts.push(warnings.length);
        worktreesUp = false;
        await handler({ type: 'refreshWorktrees' }); // outage 2: warn again
        counts.push(warnings.length);
    } finally {
        vscode.window.showWarningMessage = originalWarning;
    }
    assert.deepEqual(counts, [1, 1, 1, 1, 2]);
});

test('WV-06: a dropped post does not count as recovery', async () => {
    installVscodeMock('/tmp/offline-review-wv06-dropped');
    const { BranchSelectorWebviewProvider } = built('views/branchSelectorWebviewProvider');
    const warnings = [];
    const originalWarning = vscode.window.showWarningMessage;
    vscode.window.showWarningMessage = async message => { warnings.push(message); };
    let branchesUp = false;
    let handler;
    const provider = new BranchSelectorWebviewProvider(vscode.Uri.file(projectRoot), {
        getBranches: async () => {
            if (!branchesUp) throw new Error('git unavailable');
            return { local: { status: 'success', value: ['main'] }, remote: { status: 'success', value: [] } };
        },
        getSelectedWorktreeRoot: () => '/tmp/offline-review-wv06-dropped',
    }, { getPreferredBaseBranch: () => undefined, getActiveMode: () => 'branch', getActiveReview: () => undefined });
    provider.resolveWebviewView({
        webview: {
            options: {}, cspSource: 'vscode-resource:', asWebviewUri: uri => uri,
            onDidReceiveMessage: callback => { handler = callback; return { dispose() {} }; },
            postMessage: async () => false, // the view is hidden: VS Code drops messages
        },
    }, {}, {});
    try {
        await handler({ type: 'refreshBranches' });
        branchesUp = true;
        await handler({ type: 'refreshBranches' }); // listed, but not delivered
        branchesUp = false;
        await handler({ type: 'refreshBranches' });
    } finally {
        vscode.window.showWarningMessage = originalWarning;
    }
    assert.equal(warnings.length, 1);
});

test('the selector infers and persists no default base while the current branch is unreadable', async () => {
    installVscodeMock('/tmp/offline-review-label-unavailable');
    const { BranchSelectorWebviewProvider } = built('views/branchSelectorWebviewProvider');
    const persisted = [];
    let handler;
    const provider = new BranchSelectorWebviewProvider(vscode.Uri.file(projectRoot), {
        getBranches: async () => ({
            local: { status: 'success', value: ['feature'] }, remote: { status: 'success', value: ['origin/feature'] },
        }),
        getCurrentBranch: async () => { throw new Error('symbolic-ref failed'); },
        listWorktrees: async () => [],
        getSelectedWorktreeRoot: () => '/tmp/offline-review-label-unavailable',
        getPrimaryBranch: async () => undefined,
        getSoleLocalBranch: async () => 'feature',
        getUpstreamBranch: async () => 'origin/feature',
    }, {
        getPreferredBaseBranch: () => undefined,
        getActiveMode: () => 'branch',
        getActiveReview: () => undefined,
        setPreferredBaseBranch: base => persisted.push(base),
    });
    provider.resolveWebviewView({
        webview: {
            options: {}, cspSource: 'vscode-resource:', asWebviewUri: uri => uri,
            onDidReceiveMessage: callback => { handler = callback; return { dispose() {} }; },
            postMessage: async () => true,
        },
    }, {}, {});
    await handler({ type: 'requestState' });
    assert.deepEqual(persisted, []);
});
