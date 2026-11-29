'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const watchRefs = t => observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview');
const advanceTrackingRef = repo => repo.git('update-ref', 'refs/remotes/origin/main', repo.feature);

for (const scenario of ['ordinary', 'deleted target', 'detached', 'inactive comments deleted', 'inactive review gone', 'other window', 'deleted during apply']) {
    const titles = {
        ordinary: 'a repository event refreshes the changed remote-tracking base automatically',
        'deleted target': 'a changed base refresh uses the saved SHA after target deletion',
        detached: 'a detached checkout does not stop a saved branch review following its base',
        'inactive comments deleted': 'deleting inactive comments does not block subsequent ref checks',
        'inactive review gone': 'ref checks still run after inactive comments deletion is refused',
        'other window': 'automatic ref checks do not overwrite a different window’s selection',
        'deleted during apply': 'a review deleted during a ref refresh cannot publish or be recreated',
    };
    test(titles[scenario], { timeout: 1900 }, async t => {
        const repo = repository(t);
        repo.trackMain();
        const extra = repo.commit('ahead.txt');
        if (scenario === 'ordinary') {
            // Advance a local bare remote without moving the cached tracking ref.
            repo.git('init', '--bare', '-b', 'main', '.git/origin.git');
            repo.git('remote', 'set-url', 'origin', './.git/origin.git');
            repo.git('push', './.git/origin.git', `${repo.feature}:refs/heads/main`);
        }
        const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
        const saved = await review();
        const inactive = scenario.startsWith('inactive') ? await registry.createBranchReview('main', 'feature', false) : undefined;
        const { StorageService } = built('storage/storageService');
        if (inactive) {
            new StorageService(registry).addThread(inactive.id, { kind: 'git', ref: extra, filePath: 'ahead.txt' },
                'ahead.txt', 0, 0, 'inactive comment', 'Reviewer');
        }
        if (scenario === 'deleted target') {
            repo.git('switch', 'main');
            repo.git('branch', '-D', 'feature');
        }
        const ui = editor(t, repo);
        await ui.activate();
        const old = ui.provider.getDiffPlan();
        assert.equal(old.baseCommit, repo.main);
        if (scenario === 'detached') {
            repo.git('switch', '--detach');
            ui.notifyGit();
        }
        if (inactive) {
            ui.vscode.window.showWarningMessage = async () => {
                if (scenario === 'inactive review gone') registry.deleteReview(inactive.id);
                return 'Delete';
            };
            await ui.command('deleteCommentsFile', inactive.id);
            if (scenario === 'inactive review gone') assert.ok(ui.notices.some(message => /no longer exists/.test(message)));
        }
        const foreign = scenario === 'other window' ? await registry.createUncommittedReview('feature') : undefined;
        if (scenario === 'deleted during apply') {
            const prototype = StorageService.prototype;
            const ensure = prototype.ensureCommentsFileForReview;
            let once = true;
            t.mock.method(prototype, 'ensureCommentsFileForReview', function (...args) {
                const result = ensure.apply(this, args);
                if (once) { once = false; registry.deleteReview(saved.id); }
                return result;
            });
        }
        const check = watchRefs(t)();
        if (scenario === 'ordinary') repo.git('fetch', 'origin');
        else advanceTrackingRef(repo);
        ui.notifyGit();
        await (await check).result;
        if (scenario === 'deleted during apply') {
            assert.equal(ui.provider.getDiffPlan(), old);
            assert.deepEqual(repo.registry().reviews, []);
        } else {
            assert.equal(ui.provider.getDiffPlan().baseCommit, repo.feature);
            assert.equal(ui.provider.getDiffPlan().targetCommit, extra);
            assert.deepEqual(ui.provider.getAllFilePaths(), ['ahead.txt']);
            assert.equal(repo.registry().activeReviewId, foreign?.id ?? saved.id);
        }
    });
}

test('a ref change during startup restore is checked after the saved comparison applies', async t => {
    const repo = repository(t);
    repo.trackMain();
    repo.commit('ahead.txt');
    const ui = editor(t, repo);
    await seedRegistry(t, repo, { base: 'origin/main' }).review();
    const scan = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    let first = true;
    t.mock.method(git, 'getChangedFiles', async function (...args) {
        if (first) { first = false; await scan.wait(); }
        return original.apply(this, args);
    });
    const refs = watchRefs(t);
    const opening = ui.activate();
    await scan.entered;
    const deferred = refs();
    advanceTrackingRef(repo);
    ui.notifyGit();
    await (await deferred).result;
    const resumed = refs();
    scan.release();
    await opening;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().baseCommit, repo.feature);
    assert.deepEqual(ui.provider.getAllFilePaths(), ['ahead.txt']);
});

test('a ref change waits while Uncommitted is preparing and cannot replace it', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    await seedRegistry(t, repo, { base: 'origin/main' }).review();
    await ui.activate();
    repo.write('draft.txt', 'draft\n');
    const scan = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
        if (plan.kind === 'worktree') await scan.wait();
        return original.call(this, plan, ...args);
    });
    const refs = watchRefs(t);
    const switching = ui.command('reviewUncommitted');
    await scan.entered;
    const deferred = refs();
    advanceTrackingRef(repo);
    ui.notifyGit();
    await (await deferred).result;
    assert.equal(ui.provider.getDiffPlan().kind, 'branch');
    const resumed = refs();
    scan.release();
    await switching;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().kind, 'worktree');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['draft.txt']);
});

test('a ref lookup overtaken by a cancelled dialog is retried', async t => {
    const repo = repository(t);
    repo.trackMain();
    repo.commit('ahead.txt');
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    await review();
    const other = await registry.createUncommittedReview('main', false);
    await ui.activate();
    const blocked = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getCommitHash;
    let first = true;
    t.mock.method(git, 'getCommitHash', async function (ref, ...args) {
        const result = await original.call(this, ref, ...args);
        if (first && ref === 'origin/main') { first = false; await blocked.wait(); }
        return result;
    });
    const refs = watchRefs(t);
    const check = refs();
    advanceTrackingRef(repo);
    ui.notifyGit();
    await blocked.entered;
    ui.vscode.window.showWarningMessage = async () => 'Cancel';
    await ui.command('activateReview', other.id);
    const resumed = refs();
    blocked.release();
    await (await check).result;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().baseCommit, repo.feature);
    assert.deepEqual(ui.provider.getAllFilePaths(), ['ahead.txt']);
});

test('a branch comparison uses local target commits and excludes uncommitted files', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    await ui.activate();
    const head = observe(t, 'session/reviewSession', 'ReviewSession', 'handleHeadChanged')();
    const local = repo.commit('local-only.txt');
    repo.write('draft.txt', 'uncommitted\n');
    ui.notifyGit();
    await (await head).result;
    assert.equal(ui.provider.getDiffPlan().targetCommit, local);
    assert.deepEqual(ui.provider.getAllFilePaths().sort(), ['feature.txt', 'local-only.txt']);
});
