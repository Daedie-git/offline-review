'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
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
    const startup = observeSession(t, 'restore')();
    await ui.activate();
    return { repo, ui, registry, initial, session: (await startup).receiver };
}

function blockScan(t, ...targets) {
    const blocked = new Map(targets.map(target => [target, gate()]));
    const git = built('git/gitService').GitService.prototype;
    const scan = git.getChangedFiles;
    const seen = new Set();
    t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
        const target = plan.targetBranch ?? plan.branch;
        if (!seen.has(target) && blocked.has(target)) {
            seen.add(target);
            await blocked.get(target).wait();
        }
        return scan.call(this, plan, ...args);
    });
    return blocked;
}

for (const position of ['running', 'queued']) {
    for (const mode of ['branch', 'worktree']) {
        test(`a saved ${mode} pick replaces a ${position} checkout refresh`, async t => {
            const { repo, ui, registry, initial, session } = await setup(t);
            repo.git('branch', 'next', 'main');
            const saved = mode === 'branch' ? initial : await registry.createUncommittedReview('next', false);
            session.reviewRegistry.reloadFromDisk();
            const target = position === 'running' ? 'next' : 'feature';
            const blocked = blockScan(t, target).get(target);
            const refresh = position === 'queued' ? ui.command('refreshComments') : undefined;
            if (refresh) await blocked.entered;
            repo.git('switch', 'next');
            ui.notifyGit();
            if (!refresh) await blocked.entered;
            const picked = ui.command('activateReview', saved.id);
            blocked.release();
            assert.equal(await picked, 'applied');
            await refresh;
            await drain(session);
            assert.equal(ui.provider.getDiffPlan().reviewId, saved.id);
            assert.equal(repo.registry().activeReviewId, saved.id);
        });
    }
}

for (const [command, answer] of [['clearActiveReview', 'Clear'], ['clearAllReviews', 'Clear all'], ['deleteReview', 'Delete']]) {
    test(`${command} drops older checkout work and preserves the comparison it cleared`, async t => {
        const { repo, ui, initial, session } = await setup(t);
        const before = ui.provider.getDiffPlan();
        const blocked = blockScan(t, 'main', 'third');
        repo.git('switch', 'main');
        ui.notifyGit();
        await blocked.get('main').entered;
        repo.git('switch', '-c', 'third');
        ui.notifyGit();
        await blocked.get('third').entered;
        ui.vscode.window.showWarningMessage = async () => answer;
        assert.equal(await ui.command(command, initial.id), 'applied');
        blocked.get('main').release();
        blocked.get('third').release();
        await drain(session);
        assert.equal(repo.registry().activeReviewId, undefined);
        assert.equal(ui.provider.getDiffPlan(), before);
        if (command === 'clearAllReviews') assert.deepEqual(repo.registry().reviews, []);
    });
}

test('a deferred detached checkout uses the reattached branch when it eventually runs', async t => {
    const { repo, ui, session } = await setup(t);
    await ui.command('reviewUncommitted');
    const blocked = blockScan(t, 'feature').get('feature');
    const refresh = ui.command('refreshComments');
    await blocked.entered;
    repo.git('switch', '--detach');
    ui.notifyGit();
    // The Git extension has not delivered the reattachment notice yet.
    repo.git('switch', 'main');
    blocked.release();
    await refresh;
    await drain(session);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'main');
    assert.ok(!ui.notices.some(message => message.includes('unavailable while HEAD is detached')));
});

for (const updatedRef of ['HEAD', 'base ref']) {
    test(`a branch pick does not publish a plan invalidated by a newer ${updatedRef} notice`, async t => {
        const { repo, ui, initial, session } = await setup(t);
        const blocked = blockScan(t, 'feature').get('feature');
        const plans = t.mock.method(ui.provider, 'applyPreparedState');
        const pick = ui.command('activateReview', initial.id);
        await blocked.entered;
        const expected = updatedRef === 'HEAD' ? repo.commit('advanced.txt') : repo.feature;
        if (updatedRef === 'base ref') repo.git('update-ref', 'refs/remotes/origin/main', expected);
        ui.notifyGit();
        blocked.release();
        assert.equal(await pick, 'applied');
        assert.ok(plans.mock.callCount() > 0);
        const property = updatedRef === 'HEAD' ? 'targetCommit' : 'baseCommit';
        assert.ok(plans.mock.calls.every(call => call.arguments[0].plan[property] === expected));
        await drain(session);
    });
}

test('checkout during Open Current follows the requested uncommitted mode', async t => {
    const { repo, ui, registry, session } = await setup(t);
    const saved = await registry.createUncommittedReview('main', false);
    session.reviewRegistry.reloadFromDisk();
    const blocked = blockScan(t, 'feature').get('feature');
    ui.vscode.window.showWarningMessage = async () => 'Open feature (Recommended)';
    const pick = ui.command('activateReview', saved.id);
    await blocked.entered;
    repo.git('switch', '-c', 'other', 'main');
    ui.notifyGit();
    blocked.release();
    await pick;
    await drain(session);
    assert.equal(ui.provider.getDiffPlan().kind, 'worktree');
    assert.equal(ui.provider.getDiffPlan().branch, 'other');
});

for (const foreign of [true, false]) {
    test(`following a linked-worktree branch on save ${foreign ? 'preserves another window’s selection' : 'updates its own persisted selection'}`, async t => {
        const { repo, ui, registry, initial, session } = await setup(t);
        const linked = path.join(repo.root, '.git', 'linked');
        repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
        await ui.command('reviewUncommitted');
        await ui.message({ type: 'selectWorktree', root: linked });
        await drain(session);
        const prior = ui.provider.getDiffPlan().reviewId;
        assert.equal(repo.registry().activeReviewId, prior);
        if (foreign) {
            // The other window wins just before this window acquires its write lock.
            const local = session.reviewRegistry;
            const select = local.setActiveReview;
            t.mock.method(local, 'setActiveReview', function (...args) {
                registry.setActiveReview(initial.id);
                return select.apply(this, args);
            });
        }
        repo.git('-C', linked, 'switch', '-c', 'next');
        const next = observeSession(t, 'prepareAndApply')();
        ui.save(path.join(linked, 'base.txt'));
        assert.equal(await (await next).result, 'applied');
        await drain(session);
        const plan = ui.provider.getDiffPlan();
        assert.equal(plan.branch, 'next');
        assert.equal(session.reviewRegistry.getActiveReview().id, plan.reviewId);
        assert.equal(repo.registry().activeReviewId, foreign ? initial.id : plan.reviewId);
        assert.equal(repo.registry().activeMode, foreign ? 'branch' : 'uncommitted');
    });
}

for (const [message, method] of [['refreshBranches', 'getBranches'], ['refreshWorktrees', 'listWorktrees']]) {
    test(`${message} suppresses a delayed failure after disposal`, async t => {
        const { ui } = await setup(t);
        const blocked = gate();
        t.mock.method(built('git/gitService').GitService.prototype, method, async () => {
            await blocked.wait();
            throw new Error('delayed Git failure');
        });
        const refresh = ui.message({ type: message });
        await blocked.entered;
        ui.dispose();
        const count = ui.notices.length;
        blocked.release();
        await refresh;
        assert.equal(ui.notices.length, count);
    });
}

test('the newest comments notice waits for an older physical read to fail', async t => {
    const { repo, ui, registry, initial, session } = await setup(t);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const target = { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' };
    const commentsPath = registry.getCommentsFilePath(initial);
    const blocked = gate();
    const resolver = session.reviewAnchorResolver;
    const prepare = resolver.prepare;
    let failing = true;
    const reads = t.mock.method(resolver, 'prepare', async function (...args) {
        if (failing) {
            await blocked.wait();
            throw new Error('transient comments read failure');
        }
        return prepare.apply(this, args);
    });
    const notice = observeSession(t, 'markCommentsStale');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const older = notice();
    const thread = storage.addThread(initial.id, target, 'feature.txt', 0, 0, 'first', 'Reviewer', 'feature.txt');
    ui.notifyComments(commentsPath);
    t.mock.timers.tick(400);
    await blocked.entered;
    const newer = notice();
    storage.addReplyToThread(initial.id, thread.id, 'latest', 'Reviewer');
    ui.notifyComments(commentsPath);
    t.mock.timers.tick(400);
    assert.equal(await (await older).result, 'superseded');
    t.mock.timers.tick(250); // Longer than the former 200 ms replacement timer.
    await nextTurn();
    const readsWhileUnavailable = reads.mock.callCount();
    failing = false;
    blocked.release();
    assert.equal(await (await newer).result, 'applied');
    assert.equal(readsWhileUnavailable, 1);
    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(resolver.getAppliedState().projections[0].thread.comments.map(comment => comment.body), ['first', 'latest']);
});
