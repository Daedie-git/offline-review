'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

async function savedPair(t) {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    const before = await review();
    const next = await registry.createBranchReview('origin/main', 'feature', false);
    await ui.activate();
    return { repo, ui, registry, before, next };
}

async function selectBase(t, ui, branch) {
    const pick = observe(t, 'session/reviewSession', 'ReviewSession', 'handleBaseSelected')();
    await ui.message({ type: 'selectBase', branch });
    return (await pick).result;
}

test('a base pick leaves the selector and shared choice committed until the prepared plan applies', async t => {
    const { repo, ui, before, next } = await savedPair(t);
    const blocked = gate();
    const git = built('git/gitService').GitService.prototype;
    const scan = git.getChangedFiles;
    t.mock.method(git, 'getChangedFiles', async function (plan) {
        if (plan.reviewId === next.id) await blocked.wait();
        return scan.call(this, plan);
    });
    const picking = selectBase(t, ui, 'origin/main');
    await blocked.entered;
    const pending = repo.registry();
    const duringBase = ui.state.base;
    blocked.release();
    assert.equal(await picking, 'applied');
    assert.equal(pending.activeReviewId, before.id);
    assert.equal(pending.preferredBaseBranch, 'main');
    assert.equal(duringBase, 'main');
    assert.equal(repo.registry().activeReviewId, next.id);
    assert.equal(repo.registry().preferredBaseBranch, 'origin/main');
    assert.equal(ui.state.base, 'origin/main');
});

test('a failed mode open does not save its inferred base', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const saved = await seedRegistry(t, repo).registry.createUncommittedReview('feature');
    await ui.activate();
    const plan = ui.provider.getDiffPlan();
    const git = built('git/gitService').GitService.prototype;
    t.mock.method(git, 'getChangedFiles', async () => { throw new Error('comparison unavailable'); });
    assert.equal(await ui.command('reviewActiveBranch'), 'failed');
    assert.equal(repo.registry().preferredBaseBranch, undefined);
    assert.equal(repo.registry().activeReviewId, saved.id);
    assert.equal(ui.provider.getDiffPlan(), plan);
});

test('a failed selection write never publishes the prepared plan or rolls back the registry', async t => {
    const { repo, ui, before, next } = await savedPair(t);
    const { ReviewRegistry } = built('services/reviewRegistry');
    const prototype = ReviewRegistry.prototype;
    const save = prototype.saveRegistry;
    const writes = t.mock.method(prototype, 'saveRegistry', function (...args) {
        if (this.getActiveReview()?.id === next.id) throw new Error('registry write failed');
        return save.apply(this, args);
    });
    const prepared = t.mock.method(ui.provider, 'prepareRefresh');
    const applied = t.mock.method(ui.provider, 'applyPreparedState');
    const disk = repo.registry();
    assert.equal(await selectBase(t, ui, 'origin/main'), 'failed');
    assert.equal(prepared.mock.callCount(), 1);
    assert.equal(applied.mock.callCount(), 0);
    assert.equal(writes.mock.callCount(), 1, 'there is only the selection commit attempt');
    assert.deepEqual(repo.registry(), disk);
    assert.equal(ui.provider.getDiffPlan().reviewId, before.id);
    assert.equal(ui.state.base, 'main');
});

test('a delayed base retry failure never changes the shown or the shared base', async t => {
    const { repo, ui, before, next } = await savedPair(t);
    const stable = built('services/reviewTransitionCoordinator').ReviewTransitionCoordinator.prototype;
    const prepare = stable.prepareStable;
    let retry = true;
    t.mock.method(stable, 'prepareStable', async function (options) {
        if (options.reviewId === next.id && retry) {
            retry = false;
            return { status: 'retry', attempts: 3 };
        }
        return prepare.call(this, options);
    });
    const git = built('git/gitService').GitService.prototype;
    t.mock.method(git, 'getChangedFiles', async () => { throw new Error('retry failed'); });
    const delayed = observe(t, 'session/requestScheduler', 'Ownership', 'delay')();
    const picking = selectBase(t, ui, 'origin/main');
    await delayed;
    const pending = repo.registry();
    const pendingBase = ui.state.base;
    assert.equal(await picking, 'failed');
    assert.equal(pending.preferredBaseBranch, 'main');
    assert.equal(pendingBase, 'main');
    assert.equal(repo.registry().preferredBaseBranch, 'main');
    assert.equal(ui.provider.getDiffPlan().reviewId, before.id);
    assert.equal(ui.state.base, 'main');
});

test('Refresh retries this window’s unpublished choice without overwriting another window', async t => {
    const { repo, ui, registry, before, next } = await savedPair(t);
    const provider = ui.provider;
    const apply = provider.applyPreparedState;
    let fail = true;
    t.mock.method(provider, 'applyPreparedState', function (state) {
        if (fail && state.plan.reviewId === next.id) {
            fail = false;
            throw new Error('display update failed');
        }
        return apply.call(this, state);
    });
    assert.equal(await selectBase(t, ui, 'origin/main'), 'failed');
    assert.equal(repo.registry().activeReviewId, next.id);
    assert.equal(repo.registry().preferredBaseBranch, 'origin/main');
    assert.equal(provider.getDiffPlan().reviewId, before.id);
    assert.equal(ui.state.base, 'main');

    repo.git('branch', 'foreign', 'main');
    const foreign = await registry.createBranchReview('main', 'foreign');
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.equal(provider.getDiffPlan().reviewId, next.id);
    assert.equal(ui.state.base, 'origin/main');
    assert.equal(repo.registry().activeReviewId, foreign.id);
    assert.equal(repo.registry().preferredBaseBranch, 'main');
});

test('a selector state request keeps a displayed deleted base during publication recovery', async t => {
    const { repo, ui, before, next } = await savedPair(t);
    t.mock.method(ui.provider, 'applyPreparedState', () => { throw new Error('display update failed'); });
    assert.equal(await ui.command('activateReview', next.id), 'failed');
    repo.git('branch', '-D', 'main');
    await ui.message({ type: 'requestState' });
    assert.equal(ui.provider.getDiffPlan().reviewId, before.id);
    assert.equal(ui.state.base, 'main');
    assert.equal(repo.registry().activeReviewId, next.id);
    assert.equal(repo.registry().preferredBaseBranch, 'origin/main');
});

test('a committed but undisplayed review cannot receive comment mutations', async t => {
    const { repo, ui, registry, before, next } = await savedPair(t);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const target = { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' };
    const saved = storage.addThread(next.id, target, 'feature.txt', 0, 0, 'saved', 'Reviewer', 'feature.txt');
    t.mock.method(ui.provider, 'applyPreparedState', () => { throw new Error('display update failed'); });
    assert.equal(await selectBase(t, ui, 'origin/main'), 'failed');
    assert.equal(ui.provider.getDiffPlan().reviewId, before.id);
    assert.equal(repo.registry().activeReviewId, next.id);
    // VS Code may deliver a command for a thread object retained by an old editor.
    const thread = { __threadData: { reviewId: next.id, threadId: saved.id }, comments: [{}] };
    await ui.command('replyComment', { thread, text: 'not shown' });
    const afterReply = storage.loadCommentsForReview(next.id).threads[0].comments;
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteCommentsFile', next.id), 'failed');
    const afterDelete = storage.loadCommentsForReview(next.id).threads;
    assert.deepEqual(afterReply.map(comment => comment.body), ['saved']);
    assert.deepEqual(afterDelete.map(thread => thread.id), [saved.id]);
});
