'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const observeSession = (t, method) => observe(t, 'session/reviewSession', 'ReviewSession', method);
const drain = session => session.scheduler.enqueue('test:drain', async () => 'applied');

async function setup(t) {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    const initial = await review();
    const starting = observeSession(t, 'restore')();
    await ui.activate();
    return { repo, ui, registry, initial, session: (await starting).receiver };
}

function blockScan(t, matches, shouldFail = () => false) {
    const blocked = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    let first = true;
    const scan = t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
        if (shouldFail(plan)) throw new Error('simulated comparison failure');
        if (first && matches(plan)) {
            first = false;
            await blocked.wait();
        }
        return original.call(this, plan, ...args);
    });
    return { ...blocked, scan };
}

for (const scenario of ['cancelled saved-worktree', 'failed saved-branch', 'failed mode', 'failed Open Current']) {
    test(`a ${scenario} pick leaves checkout reconciliation pending`, async t => {
        const { repo, ui, registry, initial, session } = await setup(t);
        const openCurrent = scenario === 'failed Open Current';
        const saved = await registry.createUncommittedReview('feature', false);
        session.reviewRegistry.reloadFromDisk();
        if (!openCurrent) await ui.command('reviewUncommitted');
        const kind = openCurrent ? 'branch' : 'worktree';
        const blocked = blockScan(t, plan => plan.kind === kind && (plan.branch ?? plan.targetBranch) === 'main', plan => {
            if (scenario === 'failed saved-branch') return plan.kind === 'branch' && plan.targetBranch === 'feature';
            if (scenario === 'failed mode') return plan.kind === 'branch';
            return openCurrent && plan.kind === 'worktree';
        });
        repo.git('switch', 'main');
        ui.notifyGit();
        await blocked.entered;
        ui.vscode.window.showWarningMessage = async () => openCurrent ? 'Open main (Recommended)' : 'Cancel';
        const picked = scenario === 'failed mode' ? ui.command('reviewActiveBranch')
            : ui.command('activateReview', scenario === 'failed saved-branch' ? initial.id : saved.id);
        assert.equal(await picked, 'failed');
        blocked.release();
        await drain(session);
        const plan = ui.provider.getDiffPlan();
        assert.equal(plan.kind, kind);
        assert.equal(plan.branch ?? plan.targetBranch, 'main');
        assert.equal(repo.registry().activeReviewId, plan.reviewId);
    });
}

test('a saved-worktree checkout reconciles the display if the saved review fails to apply', async t => {
    const { ui, registry, session } = await setup(t);
    const saved = await registry.createUncommittedReview('main', false);
    session.reviewRegistry.reloadFromDisk();
    const git = built('git/gitService').GitService.prototype;
    const checkout = git.checkoutBranch;
    t.mock.method(git, 'checkoutBranch', async function (...args) {
        await checkout.apply(this, args);
        ui.notifyGit();
    });
    blockScan(t, () => false, plan => plan.kind === 'worktree');
    ui.vscode.window.showWarningMessage = async () => 'Switch to main';
    assert.equal(await ui.command('activateReview', saved.id), 'failed');
    await drain(session);
    const plan = ui.provider.getDiffPlan();
    assert.equal(plan.kind, 'branch');
    assert.equal(plan.targetBranch, 'main');
});

test('status notices during a slow branch scan do not restart it', async t => {
    const { ui } = await setup(t);
    const blocked = blockScan(t, () => true);
    const refresh = ui.command('refreshFiles');
    await blocked.entered;
    for (let tick = 0; tick < 3; tick++) {
        ui.notifyGit(); // Repository status event with unchanged HEAD and refs.
        await new Promise(resolve => setImmediate(resolve));
    }
    blocked.release();
    assert.equal(await refresh, 'applied');
    assert.equal(blocked.scan.mock.callCount(), 1);
});

test('a Git lookup failure during checkout keeps the review until the next Git notice', async t => {
    const { repo, ui, session } = await setup(t);
    await ui.command('reviewUncommitted');
    const before = ui.provider.getDiffPlan();
    const git = built('git/gitService').GitService.prototype;
    const original = git.execGit;
    let fail = true;
    t.mock.method(git, 'execGit', function (args, ...rest) {
        if (fail && args[0] === 'symbolic-ref') {
            fail = false;
            return Promise.reject(new Error('simulated Git process failure'));
        }
        return original.call(this, args, ...rest);
    });
    repo.git('switch', 'main');
    ui.notifyGit();
    await drain(session);
    assert.equal(ui.provider.getDiffPlan(), before);
    assert.equal(repo.registry().activeReviewId, before.reviewId);
    assert.ok(!ui.notices.some(message => message.includes('unavailable while HEAD is detached')));
    ui.notifyGit(); // No new checkout event: just Git becoming reachable again.
    await drain(session);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'main');
});

test('first-use checkout ownership survives a second checkout before the first branch lookup returns', async t => {
    const repo = repository(t);
    repo.trackMain();
    repo.git('branch', 'other', 'main');
    repo.git('branch', 'third', 'main');
    const ui = editor(t, repo);
    const startupScan = blockScan(t, plan => plan.targetBranch === 'feature');
    const branchLookup = gate();
    const git = built('git/gitService').GitService.prototype;
    const getBranch = git.getCurrentBranch;
    let hold = false;
    t.mock.method(git, 'getCurrentBranch', async function () {
        const branch = await getBranch.call(this);
        if (hold) { hold = false; await branchLookup.wait(); }
        return branch;
    });
    const starting = observeSession(t, 'restore')();
    const activation = ui.activate();
    await startupScan.entered;
    const { receiver: session } = await starting;
    repo.git('switch', 'other');
    hold = true;
    ui.notifyGit();
    await branchLookup.entered;
    repo.git('switch', 'third');
    ui.notifyGit();
    startupScan.release();
    branchLookup.release();
    await activation;
    await drain(session);
    const plan = ui.provider.getDiffPlan();
    assert.equal(plan?.targetBranch, 'third');
    assert.equal(repo.registry().activeReviewId, plan.reviewId);
});

test('deleting an inactive comparison prevents its pending checkout refresh from recreating it', async t => {
    const { repo, ui, registry, initial, session } = await setup(t);
    const saved = await registry.createBranchReview('origin/main', 'main', false);
    session.reviewRegistry.reloadFromDisk();
    const blocked = blockScan(t, plan => plan.targetBranch === 'main');
    repo.git('switch', 'main');
    ui.notifyGit();
    await blocked.entered;
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteReview', saved.id), 'applied');
    blocked.release();
    await drain(session);
    assert.ok(!repo.registry().reviews.some(review => review.mode === 'branch'
        && review.baseBranch === 'origin/main' && review.targetBranch === 'main'));
    assert.equal(ui.provider.getDiffPlan().reviewId, initial.id);
    // Excluding an older job is not a tombstone: a new user choice can open it.
    assert.equal(await ui.command('reviewActiveBranch'), 'applied');
    assert.equal(ui.provider.getDiffPlan().targetBranch, 'main');
});
