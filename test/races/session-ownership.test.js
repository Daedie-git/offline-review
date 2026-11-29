'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

test('a mode command resolves superseded while its old Git call is still blocked', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    const lookup = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getCurrentBranch;
    let first = true;
    t.mock.method(git, 'getCurrentBranch', async function () {
        if (first) { first = false; await lookup.wait(); }
        return original.call(this);
    });
    const older = ui.command('reviewActiveBranch');
    await lookup.entered;
    const newer = ui.command('reviewUncommitted');
    assert.equal(await older, 'superseded');
    assert.equal(await newer, 'applied');
    assert.equal(ui.provider.getDiffPlan().kind, 'worktree');
    // Do not release the older Git call.
});

test('a superseded mode cannot persist a review after its commit lookup returns', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.git('branch', 'other-base', 'main');
    seedRegistry(t, repo, { seen: true }).registry.setPreferredBaseBranch('other-base');
    await ui.activate();
    const lookup = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getCommitHash;
    t.mock.method(git, 'getCommitHash', async function (ref) {
        if (ref === 'other-base') await lookup.wait();
        return original.call(this, ref);
    });
    const storing = observe(t, 'services/reviewRegistry', 'ReviewRegistry', 'createBranchReview')();
    const old = ui.command('reviewActiveBranch');
    await lookup.entered;
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    assert.equal(await old, 'superseded');
    lookup.release();
    await assert.rejects((await storing).result, { name: 'AbortError' });
    assert.deepEqual(repo.registry().reviews.map(review => review.mode), ['uncommitted']);
});

test('an explicit saved branch comparison is not retargeted by a checkout during preparation', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.git('branch', 'other', 'main');
    const saved = await seedRegistry(t, repo, { active: false, seen: true }).review();
    await ui.activate();
    const scan = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    let first = true;
    t.mock.method(git, 'getChangedFiles', async function (...args) {
        if (first) { first = false; await scan.wait(); }
        return original.apply(this, args);
    });
    const picking = ui.command('activateReview', saved.id);
    await scan.entered;
    const refresh = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshHead')();
    repo.git('switch', 'other');
    ui.notifyGit();
    scan.release();
    assert.equal(await picking, 'applied');
    await (await refresh).result;
    assert.equal(ui.provider.getDiffPlan().targetBranch, 'feature');
    assert.equal(repo.registry().activeReviewId, saved.id);
});

test('a saved worktree activation survives the checkout it initiated', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const saved = await registry.createUncommittedReview('main', false);
    await ui.activate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.checkoutBranch;
    t.mock.method(git, 'checkoutBranch', async function (...args) {
        await original.apply(this, args);
        ui.notifyGit();
    });
    ui.vscode.window.showWarningMessage = async () => 'Switch to main';
    assert.equal(await ui.command('activateReview', saved.id), 'applied');
    assert.equal(repo.git('branch', '--show-current'), 'main');
    assert.equal(ui.provider.getDiffPlan().reviewId, saved.id);
});

test('a Delete confirmation answered after a newer selection deletes nothing', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const saved = await seedRegistry(t, repo).review();
    await ui.activate();
    const dialog = gate();
    ui.vscode.window.showWarningMessage = async () => { await dialog.wait(); return 'Delete'; };
    const deleting = ui.command('deleteReview', saved.id);
    await dialog.entered;
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    assert.equal(await deleting, 'superseded');
    const after = repo.registry();
    dialog.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(repo.registry(), after);
    assert.ok(after.reviews.some(review => review.id === saved.id));
    assert.equal(ui.provider.getDiffPlan().reviewId, after.activeReviewId);
});

for (const command of ['deleteReview', 'activateReview']) {
    test(`${command} resolves superseded on disposal even if the dialog never answers`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const { registry, review } = seedRegistry(t, repo);
        const branch = await review();
        const saved = await registry.createUncommittedReview('main', false);
        await ui.activate();
        const before = repo.registry();
        const dialog = gate();
        ui.vscode.window.showWarningMessage = () => dialog.wait();
        const pending = ui.command(command, command === 'deleteReview' ? branch.id : saved.id);
        await dialog.entered;
        ui.dispose();
        assert.equal(await pending, 'superseded');
        assert.deepEqual(repo.registry(), before);
        assert.equal(repo.git('branch', '--show-current'), 'feature');
    });
}

test('a newer mode click wins while a webview worktree pick is validating', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'second', linked, 'main');
    await ui.activate();
    const validation = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.validateLinkedWorktreeRoot;
    t.mock.method(git, 'validateLinkedWorktreeRoot', async function (root) {
        if (root === linked) await validation.wait();
        return original.call(this, root);
    });
    const selection = observe(t, 'git/gitService', 'GitService', 'selectWorktree')();
    const older = ui.message({ type: 'selectWorktree', root: linked });
    await validation.entered;
    await ui.message({ type: 'reviewUncommitted' });
    await older;
    const plan = ui.provider.getDiffPlan();
    assert.equal(plan.kind, 'worktree');
    validation.release();
    const { receiver, result } = await selection;
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(receiver.getSelectedWorktreeRoot(), plan.worktreeRoot);
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.equal(repo.registry().activeReviewId, plan.reviewId);
});
