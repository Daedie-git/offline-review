'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const headCheck = t => observe(t, 'session/reviewSession', 'ReviewSession', 'refreshHead');

function blockFirst(t, prototype, method, matches, { fails = false } = {}) {
    const blocked = gate();
    const original = prototype[method];
    let first = true;
    t.mock.method(prototype, method, async function (...args) {
        if (first && matches(...args)) {
            first = false;
            await blocked.wait();
            if (fails) throw new Error('transient Git lookup failure');
        }
        return original.apply(this, args);
    });
    return blocked;
}

for (const branchFirst of [false, true]) {
    test(`an explicit ${branchFirst ? 'Uncommitted' : 'Active branch'} switch beats a delayed HEAD check`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        repo.write('dirty.txt', 'worktree change\n');
        await ui.activate();
        if (!branchFirst) await ui.command('reviewUncommitted');
        const git = built('git/gitService').GitService.prototype;
        const blocked = branchFirst ? blockFirst(t, git, 'resolveCommit', ref => ref === 'feature')
            : blockFirst(t, git, 'getCurrentBranch', () => true);
        const check = headCheck(t)();
        const current = repo.commit('tip.txt');
        ui.notifyGit();
        await blocked.entered;
        await ui.command(branchFirst ? 'reviewUncommitted' : 'reviewActiveBranch');
        const explicit = ui.provider.getDiffPlan();
        blocked.release();
        await (await check).result;
        assert.equal(ui.provider.getDiffPlan(), explicit);
        assert.equal(repo.registry().activeMode, branchFirst ? 'uncommitted' : 'branch');
        assert.equal(ui.state.mode, repo.registry().activeMode);
        assert.equal(branchFirst ? explicit.headCommit : explicit.targetCommit, current);
        const file = branchFirst ? 'dirty.txt' : 'tip.txt';
        ui.check(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === file));
        assert.ok(repo.registry().reviews.find(review => review.id === explicit.reviewId).reviewedFiles.includes(file));
    });
}

test('a HEAD check overtaken by a cancelled saved-review dialog still refreshes', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const other = await seedRegistry(t, repo).registry.createUncommittedReview('main', false);
    await ui.activate();
    await ui.command('reviewUncommitted');
    const git = built('git/gitService').GitService.prototype;
    const blocked = blockFirst(t, git, 'getCurrentBranch', () => true);
    const observeHead = headCheck(t);
    const check = observeHead();
    const current = repo.commit('tip.txt');
    ui.notifyGit();
    await blocked.entered;
    ui.vscode.window.showWarningMessage = async () => 'Cancel';
    const resumed = observeHead();
    await ui.command('activateReview', other.id);
    blocked.release();
    await (await check).result;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().headCommit, current);
});

test('a commit during a pending Active branch click updates the new branch review', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    await ui.command('reviewUncommitted');
    const git = built('git/gitService').GitService.prototype;
    const blocked = blockFirst(t, git, 'getChangedFiles', plan => plan.kind === 'branch');
    const clicking = ui.command('reviewActiveBranch');
    await blocked.entered;
    const current = repo.commit('tip.txt');
    const onHead = headCheck(t);
    const resumed = onHead();
    ui.notifyGit();
    blocked.release();
    await clicking;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().targetCommit, current);
    assert.equal(repo.registry().activeMode, 'branch');
    assert.ok(ui.provider.getAllFilePaths().includes('tip.txt'));
});

for (const samePath of [false, true]) {
    test(`a reset pair during a cancelled dialog ${samePath ? 'reanchors comments on the same changed path' : 'removes discarded tracked edits'}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const { registry } = seedRegistry(t, repo);
        const other = await registry.createUncommittedReview('main', false);
        repo.git('switch', '-c', 'alternate');
        repo.commit('base.txt', samePath ? 'inserted line\ndirty line\n' : 'replacement line\n');
        repo.git('switch', 'feature');
        repo.write('base.txt', 'dirty line\n');
        repo.git('add', 'base.txt');
        await ui.activate();
        await ui.command('reviewUncommitted');
        const previous = ui.provider.getDiffPlan();
        const { StorageService } = built('storage/storageService');
        if (samePath) {
            registry.reloadFromDisk();
            const storage = new StorageService(registry);
            storage.addThread(previous.reviewId, {
                kind: 'worktree', reviewId: previous.reviewId, planId: previous.planId,
                headCommit: previous.headCommit, filePath: 'base.txt',
            }, 'base.txt', 0, 0, 'original line', 'Reviewer', 'dirty line');
            await ui.command('refreshFiles');
        }
        const dialog = gate();
        ui.vscode.window.showWarningMessage = async () => { await dialog.wait(); return 'Cancel'; };
        const picking = ui.command('activateReview', other.id);
        await dialog.entered;
        const onHead = headCheck(t);
        repo.git('reset', '--hard', samePath ? 'alternate' : 'main');
        ui.notifyGit();
        repo.git('reset', samePath ? '--soft' : '--hard', repo.feature);
        ui.notifyGit();
        const resumed = onHead();
        dialog.release();
        await picking;
        const check = await resumed;
        await check.result;
        if (samePath) {
            const anchorStatus = () => check.receiver.reviewAnchorResolver.getAppliedState().projections[0].anchorStatus;
            const automatic = anchorStatus();
            await ui.command('refreshFiles');
            assert.equal(anchorStatus(), 'reanchored');
            assert.equal(automatic, anchorStatus(), 'automatic refresh should resolve the same bytes as Refresh');
        } else {
            assert.deepEqual(ui.provider.getAllFilePaths(), []);
        }
    });
}

test('a reset pair refreshes bytes in the existing unannotated worktree tab', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const other = await registry.createUncommittedReview('main', false);
    repo.write('base.txt', 'one\ntwo\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const plan = ui.provider.getDiffPlan();
    const document = await ui.openVirtualDocument(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'base.txt').rightUri);
    const obsoleteUri = built('git/gitService').getDiffDocumentUri({ ...plan.right, planId: other.id },
        'base.txt', 'modified', plan.reviewId, plan.worktreeRoot);
    await ui.openVirtualDocument(obsoleteUri);
    const changes = [];
    const reads = [];
    ui.onVirtualContentChange(uri => {
        changes.push(uri.toString());
        if (uri.toString() === document.uri.toString()) reads.push(ui.refreshVirtualDocument(document));
    });
    const dialog = gate();
    ui.vscode.window.showWarningMessage = async () => { await dialog.wait(); return 'Cancel'; };
    const choosing = ui.command('activateReview', other.id);
    await dialog.entered;
    const checking = headCheck(t)();
    repo.git('reset', '--soft', 'main');
    ui.notifyGit();
    repo.write('base.txt', 'two\none\n');
    repo.git('reset', '--soft', repo.feature);
    ui.notifyGit();
    dialog.release();
    await choosing;
    await (await checking).result;
    await Promise.all(reads);
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.deepEqual(changes, [document.uri.toString()]);
    assert.equal(document.getText(), 'two\none\n');
});

test('a superseded worktree scan stops after the current annotated file', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const saved = await registry.createUncommittedReview('feature', false);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    for (let index = 0; index < 3; index++) {
        const file = `asset-${index}`;
        repo.write(file, 'asset');
        storage.addThread(saved.id, { kind: 'worktree', reviewId: saved.id, headCommit: repo.feature,
            planId: saved.id, filePath: file }, file, 0, 0, 'comment', 'Reviewer', 'asset');
    }
    await ui.activate();
    const reading = gate();
    const git = built('git/gitService').GitService.prototype;
    const read = git.getWorktreeAnchorBytes;
    let calls = 0;
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (target, file, ...args) {
        if (file.startsWith('asset-')) {
            calls++;
            await reading.wait();
        }
        return read.call(this, target, file, ...args);
    });
    const started = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'prepare')();
    const choosing = ui.command('reviewUncommitted');
    const scan = await started;
    const settled = scan.result.then(() => undefined, error => error);
    await reading.entered;
    try {
        assert.equal(await ui.command('reviewActiveBranch'), 'applied');
        assert.equal(await choosing, 'superseded');
    } finally {
        reading.release();
    }
    const error = await settled;
    assert.equal(calls, 1);
    assert.equal(error?.name, 'AbortError');
});

test('a moved HEAD triggers one changed-files scan, not a redundant comparison scan', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    for (let i = 0; i < 12; i++) repo.write(`untracked/${i}.txt`, 'draft\n');
    await ui.command('reviewUncommitted');
    const git = built('git/gitService').GitService.prototype;
    const scan = t.mock.method(git, 'getChangedFiles');
    const onHead = headCheck(t)();
    const current = repo.commit('tip.txt');
    ui.notifyGit();
    await (await onHead).result;
    assert.equal(ui.provider.getDiffPlan().headCommit, current);
    assert.equal(scan.mock.calls.filter(call => call.arguments[0].kind === 'worktree').length, 1);
    assert.equal(ui.provider.getAllFilePaths().length, 12);
});

test('a HEAD refresh leaves another window’s active review selection intact', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    const second = await seedRegistry(t, repo).registry.createUncommittedReview('feature');
    const onHead = headCheck(t)();
    const current = repo.commit('tip.txt');
    ui.notifyGit();
    await (await onHead).result;
    assert.equal(ui.provider.getDiffPlan().targetCommit, current);
    assert.equal(repo.registry().activeReviewId, second.id);
});

test('a detached checkout clears the local worktree plan even if the registry is unreadable', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    await ui.command('reviewUncommitted');
    const original = fs.readFileSync(repo.registryPath);
    fs.writeFileSync(repo.registryPath, '{');
    const clearing = observe(t, 'session/reviewSession', 'ReviewSession', 'clearReviewUi');
    const nextClear = clearing();
    repo.git('switch', '--detach');
    ui.notifyGit();
    const { receiver, result } = await nextClear;
    await result;
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.equal(receiver.reviewRegistry.getActiveReview(), undefined);
    fs.writeFileSync(repo.registryPath, original);
    const reattaching = clearing();
    repo.git('switch', 'feature');
    ui.notifyGit();
    await (await reattaching).result;
    assert.equal(ui.provider.getDiffPlan(), undefined);
});

for (const manuallyRefreshed of [false, true]) {
    test(`the next Git event ${manuallyRefreshed ? 'does not rescan a manually recovered plan' : 'retries a failed HEAD lookup'}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        repo.write('dirty.txt', 'draft\n');
        await ui.activate();
        await ui.command('reviewUncommitted');
        const blocked = blockFirst(t, built('git/gitService').GitService.prototype, 'getCurrentBranch', () => true, { fails: true });
        const onHead = headCheck(t);
        const first = observe(t, 'session/reviewSession', 'ReviewSession', 'handleHeadChanged')();
        const current = repo.commit('tip.txt');
        ui.notifyGit();
        await blocked.entered;
        blocked.release();
        assert.equal(await (await first).result, 'wait');
        if (manuallyRefreshed) await ui.command('refreshFiles');
        const before = ui.provider.getDiffPlan();
        const retry = onHead();
        ui.notifyGit(); // Same branch and SHA: a Git status-only event.
        await (await retry).result;
        assert.equal(ui.provider.getDiffPlan().headCommit, current);
        if (manuallyRefreshed) {
            assert.equal(ui.provider.getDiffPlan(), before);
            const draft = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'dirty.txt');
            const { receiver } = await retry;
            assert.equal(receiver.commentController.captureNewThreadReviewId(draft.rightUri, 'dirty.txt'), before.reviewId);
        }
    });
}

test('a mode click whose branch lookup fails leaves HEAD refreshes recoverable', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    await ui.command('reviewUncommitted');
    const blocked = blockFirst(t, built('git/gitService').GitService.prototype, 'getCurrentBranch', () => true, { fails: true });
    const clicking = ui.command('reviewActiveBranch');
    await blocked.entered;
    blocked.release();
    await clicking;
    assert.ok(ui.notices.some(message => message.includes('transient Git lookup failure')));
    const check = headCheck(t)();
    const current = repo.commit('tip.txt');
    ui.notifyGit();
    await (await check).result;
    assert.equal(ui.provider.getDiffPlan().headCommit, current);
});

test('a commit noticed during a failing mode lookup is not lost', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    await ui.command('reviewUncommitted');
    const git = built('git/gitService').GitService.prototype;
    const blocked = blockFirst(t, git, 'getCurrentBranch', () => true, { fails: true });
    const clicking = ui.command('reviewActiveBranch');
    await blocked.entered;
    const onHead = headCheck(t);
    const resumed = onHead();
    const current = repo.commit('tip.txt');
    ui.notifyGit();
    blocked.release();
    await clicking;
    await (await resumed).result;
    assert.equal(ui.provider.getDiffPlan().headCommit, current);
    assert.equal(repo.registry().activeMode, 'uncommitted');
});

test('an older mode lookup rejection does not clear a newer successful switch', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    const blocked = blockFirst(t, built('git/gitService').GitService.prototype, 'getCurrentBranch', () => true, { fails: true });
    const old = ui.command('reviewActiveBranch');
    await blocked.entered;
    await ui.command('reviewUncommitted');
    const applied = ui.provider.getDiffPlan();
    blocked.release();
    await old;
    assert.equal(applied.kind, 'worktree');
    assert.equal(ui.provider.getDiffPlan(), applied);
    assert.equal(repo.registry().activeReviewId, applied.reviewId);
});

test('a recovered registry does not revive a comparison for the wrong checkout', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    repo.trackMain();
    repo.git('branch', 'other', 'main');
    await ui.activate();
    const backup = fs.readFileSync(repo.registryPath);
    fs.unlinkSync(repo.registryPath);
    const checking = headCheck(t)();
    repo.commit('tip.txt');
    ui.notifyGit();
    await (await checking).result;
    const opening = observe(t, 'session/reviewSession', 'ReviewSession', 'openMode')();
    const clearing = observe(t, 'session/reviewSession', 'ReviewSession', 'clearReviewUi')();
    repo.git('switch', 'other');
    ui.notifyGit();
    await (await Promise.race([opening, clearing])).result;
    fs.mkdirSync(path.dirname(repo.registryPath), { recursive: true });
    fs.writeFileSync(repo.registryPath, backup);
    const selecting = observe(t, 'session/reviewSession', 'ReviewSession', 'handleBaseSelected')();
    await ui.message({ type: 'selectBase', branch: 'origin/main' });
    assert.equal(await (await selecting).result, 'applied', ui.notices.join('\n'));
    assert.equal(ui.provider.getDiffPlan().targetBranch, 'other');
});
