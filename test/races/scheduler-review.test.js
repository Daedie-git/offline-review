'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const observeSession = (t, method) => observe(t, 'session/reviewSession', 'ReviewSession', method);

async function activate(t, repo, ui = editor(t, repo)) {
    const restoring = observeSession(t, 'restore')();
    await ui.activate();
    return { ui, session: (await restoring).receiver };
}

// No debounce sleep: wait for already ready checkout work, if any, to drain.
const afterCheckout = session => session.scheduler.enqueue('test:after-checkout', async () => 'applied');

function blockScan(t, matches = () => true) {
    const blocked = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    let first = true;
    const scan = t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
        if (first && matches(plan)) {
            first = false;
            await blocked.wait();
        }
        return original.call(this, plan, ...args);
    });
    return { ...blocked, scan };
}

for (const action of ['Refresh Comments', 'Refresh Changed Files', 'a base pick', 'Delete All Comments']) {
    test(`a checkout during ${action} opens the new checkout’s review`, async t => {
        const repo = repository(t);
        repo.trackMain();
        const { registry, review } = seedRegistry(t, repo);
        await review();
        const { ui, session } = await activate(t, repo);
        const isWorktree = action === 'Refresh Comments' || action === 'Delete All Comments';
        if (isWorktree) await ui.command('reviewUncommitted');
        const prior = ui.provider.getDiffPlan();
        registry.reloadFromDisk();
        const { StorageService } = built('storage/storageService');
        new StorageService(registry).ensureCommentsFileForReview(prior.reviewId);
        const blocked = blockScan(t);
        let request;
        if (action === 'a base pick') {
            const picking = observeSession(t, 'handleBaseSelected')();
            await ui.message({ type: 'selectBase', branch: 'origin/main' });
            request = (await picking).result;
        } else if (action === 'Delete All Comments') {
            ui.vscode.window.showWarningMessage = async () => 'Delete';
            request = ui.command('deleteCommentsFile', prior.reviewId);
        } else {
            request = ui.command(action === 'Refresh Comments' ? 'refreshComments' : 'refreshFiles');
        }
        await blocked.entered;
        repo.git('switch', '-c', 'other', 'main');
        ui.notifyGit();
        blocked.release();
        await request;
        await afterCheckout(session);
        const plan = ui.provider.getDiffPlan();
        assert.equal(isWorktree ? plan.branch : plan.targetBranch, 'other');
        assert.equal(repo.registry().activeReviewId, plan.reviewId);
    });
}

test('Refresh Comments preempts but does not discard an in-flight checkout refresh', async t => {
    const repo = repository(t);
    const { ui, session } = await activate(t, repo);
    await ui.command('reviewUncommitted');
    const blocked = blockScan(t, plan => plan.branch === 'main');
    repo.git('switch', 'main');
    ui.notifyGit();
    await blocked.entered;
    const request = ui.command('refreshComments');
    blocked.release();
    await request;
    await afterCheckout(session);
    assert.equal(ui.provider.getDiffPlan().branch, 'main');
});

test('an explicit mode click replaces an in-flight checkout refresh', async t => {
    const repo = repository(t);
    const { ui, session } = await activate(t, repo);
    const blocked = blockScan(t, plan => plan.targetBranch === 'main');
    repo.git('switch', 'main');
    ui.notifyGit();
    await blocked.entered;
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    const chosen = ui.provider.getDiffPlan();
    blocked.release();
    await afterCheckout(session);
    assert.equal(chosen.kind, 'worktree');
    assert.equal(ui.provider.getDiffPlan(), chosen);
    assert.equal(blocked.scan.mock.callCount(), 2);
});

test('a saved-worktree confirmation is revoked when the linked worktree disappears', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const saved = await seedRegistry(t, repo).registry.createUncommittedReview('main', false);
    const { ui, session } = await activate(t, repo);
    await ui.command('reviewUncommitted');
    await ui.message({ type: 'selectWorktree', root: linked });
    assert.equal(ui.provider.getDiffPlan().worktreeRoot, linked);
    const dialog = gate();
    ui.vscode.window.showWarningMessage = async () => { await dialog.wait(); return 'Switch to main'; };
    const activation = ui.command('activateReview', saved.id);
    await dialog.entered;
    repo.git('worktree', 'remove', linked);
    await ui.message({ type: 'refreshWorktrees' });
    let result;
    void activation.then(value => { result = value; });
    await new Promise(resolve => setImmediate(resolve));
    const beforeAnswer = result;
    dialog.release();
    await activation;
    await afterCheckout(session);
    assert.equal(repo.git('branch', '--show-current'), 'feature', 'the dialog must not check out Local');
    assert.equal(beforeAnswer, 'superseded', 'revocation must not wait for the dialog');
});

test('a superseded saved-review activation lets an already running Git checkout finish', {
    skip: process.platform === 'win32' ? 'requires an executable Git hook and Unix socket' : false,
}, async t => {
    const repo = repository(t);
    const saved = await seedRegistry(t, repo).registry.createUncommittedReview('main', false);
    const { ui } = await activate(t, repo);
    const hook = path.join(repo.root, '.git', 'hooks', 'post-checkout');
    const socketPath = path.join(repo.root, '.git', 'hook.sock');
    const server = net.createServer();
    const connected = new Promise(resolve => server.once('connection', resolve));
    await new Promise((resolve, reject) => server.listen(socketPath, resolve).once('error', reject));
    t.after(() => server.close());
    fs.writeFileSync(hook, `#!${process.execPath}\nrequire('node:net').connect(${JSON.stringify(socketPath)}).resume();\n`, { mode: 0o755 });
    const git = built('git/gitService').GitService.prototype;
    const original = git.execGit;
    let checkout;
    t.mock.method(git, 'execGit', function (args, ...rest) {
        const pending = original.call(this, args, ...rest);
        if (args[0] === 'checkout') checkout = pending;
        return pending;
    });
    ui.vscode.window.showWarningMessage = async () => 'Switch to main';
    const activation = ui.command('activateReview', saved.id);
    const socket = await connected; // Git already changed HEAD and is running its hook.
    try {
        assert.equal(await ui.command('reviewActiveBranch'), 'applied');
        assert.equal(await activation, 'superseded');
    } finally {
        socket.end();
    }
    await assert.doesNotReject(checkout);
    assert.equal(repo.git('branch', '--show-current'), 'main');
    assert.equal(ui.provider.getDiffPlan().kind, 'branch', 'the revoked review cannot publish');
});

test('a source save during branch preparation does not trigger another scan', async t => {
    const repo = repository(t);
    const { ui } = await activate(t, repo);
    const blocked = blockScan(t);
    const refresh = ui.command('refreshFiles');
    await blocked.entered;
    repo.write('draft.txt', 'uncommitted\n');
    ui.save(path.join(repo.root, 'draft.txt'));
    blocked.release();
    assert.equal(await refresh, 'applied');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['feature.txt']);
    assert.equal(blocked.scan.mock.callCount(), 1);
});

test('a failed worktree pick republishes the actual selection and updated list', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const { ui } = await activate(t, repo);
    await ui.message({ type: 'requestState' });
    const prior = ui.worktreeState;
    assert.ok(prior.worktrees.some(worktree => worktree.root === linked));
    repo.git('worktree', 'remove', linked);
    await ui.message({ type: 'selectWorktree', root: linked });
    assert.notEqual(ui.worktreeState, prior);
    assert.equal(ui.worktreeState.selectedRoot, repo.root);
    assert.deepEqual(ui.worktreeState.worktrees.map(worktree => worktree.root), [repo.root]);
});

test('a worktree pick superseded by a mode click still corrects the dropdown', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const { ui } = await activate(t, repo);
    await ui.message({ type: 'requestState' });
    const prior = ui.worktreeState;
    const validation = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.validateLinkedWorktreeRoot;
    t.mock.method(git, 'validateLinkedWorktreeRoot', async function (root) {
        if (root === linked) await validation.wait();
        return original.call(this, root);
    });
    const older = ui.message({ type: 'selectWorktree', root: linked });
    await validation.entered;
    await ui.command('reviewUncommitted');
    await older;
    validation.release();
    assert.notEqual(ui.worktreeState, prior);
    assert.equal(ui.worktreeState.selectedRoot, repo.root);
});

test('an older worktree correction cannot repaint over a newer pending pick', async t => {
    const repo = repository(t);
    repo.trackMain();
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const { ui } = await activate(t, repo);
    await ui.message({ type: 'requestState' });
    const prior = ui.worktreeState;
    const correction = gate();
    const newerPick = gate();
    const git = built('git/gitService').GitService.prototype;
    const list = git.listWorktrees;
    const select = git.selectWorktree;
    let holdCorrection = false;
    t.mock.method(git, 'selectWorktree', async function (root, ...args) {
        if (root === linked) {
            await newerPick.wait();
            return select.call(this, root, ...args);
        }
        try {
            return await select.call(this, root, ...args);
        } finally {
            holdCorrection = true;
        }
    });
    t.mock.method(git, 'listWorktrees', async function () {
        if (holdCorrection) {
            holdCorrection = false;
            await correction.wait();
        }
        return list.call(this);
    });
    const older = ui.message({ type: 'selectWorktree', root: path.join(repo.root, 'missing') });
    // The older click must attempt a correction when rejected.
    assert.equal(await Promise.race([correction.entered.then(() => true), older.then(() => false)]), true);
    const newer = ui.message({ type: 'selectWorktree', root: linked });
    await newerPick.entered;
    correction.release();
    await older;
    assert.equal(ui.worktreeState, prior, 'the rejected older pick no longer owns the dropdown');
    newerPick.release();
    await newer;
    assert.equal(ui.provider.getDiffPlan().worktreeRoot, linked);
});

test('saving in a linked worktree follows an external branch switch', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const { ui, session } = await activate(t, repo);
    await ui.command('reviewUncommitted');
    await ui.message({ type: 'selectWorktree', root: linked });
    assert.equal(ui.provider.getDiffPlan().branch, 'linked');
    repo.git('-C', linked, 'switch', '-c', 'next');
    const prepare = observeSession(t, 'prepareAndApply')();
    ui.save(path.join(linked, 'base.txt'));
    await (await prepare).result;
    await afterCheckout(session);
    assert.equal(ui.provider.getDiffPlan().branch, 'next');
    assert.equal(ui.provider.getDiffPlan().worktreeRoot, linked);
});

test('Clear All removes only the confirmed reviews, including across the lock boundary', async t => {
    const repo = repository(t);
    const { ui } = await activate(t, repo);
    const prior = repo.registry().activeReviewId;
    const prototype = built('services/reviewRegistry').ReviewRegistry.prototype;
    const clear = prototype.clearAllReviews;
    const registryModule = Object.keys(require.cache).find(name => name.endsWith('/services/reviewRegistry.js'));
    const vscodeMock = require.resolve('../helpers/vscodeMock');
    const createInOtherWindow = `
        const [root, commit, mock, registryPath] = process.argv.slice(1);
        require(mock).installVscodeMock(root);
        const { ReviewRegistry } = require(registryPath);
        const registry = new ReviewRegistry({ getCommitHash: async () => commit }, root);
        registry.createUncommittedReview('main').then(review => console.log(review.id));
    `;
    let newId;
    t.mock.method(prototype, 'clearAllReviews', function (...args) {
        newId = execFileSync(process.execPath, ['-e', createInOtherWindow, repo.root, repo.main, vscodeMock, registryModule], {
            encoding: 'utf8',
        }).trim();
        return clear.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Clear all';
    assert.equal(await ui.command('clearAllReviews'), 'applied');
    assert.ok(prior && newId && prior !== newId);
    assert.deepEqual(repo.registry().reviews.map(review => review.id), [newId]);
    assert.equal(repo.registry().activeReviewId, newId);
});
