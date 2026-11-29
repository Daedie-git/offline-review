'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

async function savedPair(t, nextTarget = 'feature') {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    const before = await review();
    if (nextTarget !== 'feature') repo.git('branch', nextTarget);
    const next = await registry.createBranchReview('origin/main', nextTarget, false);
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

function failPublication(t, ui, matches = () => true) {
    const apply = ui.provider.applyPreparedState;
    let fail = true;
    t.mock.method(ui.provider, 'applyPreparedState', function (state) {
        if (fail && matches(state.plan)) {
            fail = false;
            throw new Error('display update failed');
        }
        return apply.call(this, state);
    });
}

test('a publication failure clears the plan and Refresh retries without overwriting another window', async t => {
    const { repo, ui, registry, before, next } = await savedPair(t);
    const { StorageService } = built('storage/storageService');
    new StorageService(registry).addThread(before.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' },
        'feature.txt', 0, 0, 'visible', 'Reviewer', 'feature.txt');
    await ui.command('refreshComments');
    const thread = ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    assert.ok(thread);
    failPublication(t, ui, plan => plan.reviewId === next.id);
    assert.equal(await selectBase(t, ui, 'origin/main'), 'failed');
    assert.equal(repo.registry().activeReviewId, next.id);
    assert.equal(repo.registry().preferredBaseBranch, 'origin/main');
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.equal(thread.disposed, true);
    assert.match(ui.treeMessage, /Could not load .* Use Refresh to retry\./);

    repo.git('branch', 'foreign', 'main');
    const foreign = await registry.createBranchReview('main', 'foreign');
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.equal(ui.provider.getDiffPlan().reviewId, next.id);
    assert.equal(ui.state.base, 'origin/main');
    assert.equal(repo.registry().activeReviewId, foreign.id);
    assert.equal(repo.registry().preferredBaseBranch, 'main');
});

test('the selector infers a local base without writing to the registry', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    seedRegistry(t, repo, { seen: true });
    await ui.activate();
    const disk = repo.registry();
    assert.equal(ui.provider.getDiffPlan(), undefined);
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.base, 'origin/main');
    assert.deepEqual(repo.registry(), disk);
});

test('the selector keeps a saved deleted base when restore has no displayed plan', async t => {
    const repo = repository(t);
    repo.trackMain();
    repo.git('branch', 'obsolete', 'main');
    const ui = editor(t, repo);
    await seedRegistry(t, repo, { base: 'obsolete' }).review();
    repo.git('branch', '-D', 'obsolete');
    t.mock.method(built('git/gitService').GitService.prototype, 'getChangedFiles', async () => {
        throw new Error('comparison temporarily unavailable');
    });
    await ui.activate();
    const disk = repo.registry();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.equal(ui.state.base, 'obsolete');
    assert.deepEqual(repo.registry(), disk);
});

test('Refresh follows the current checkout when the saved worktree review no longer matches', async t => {
    const { repo, ui } = await savedPair(t);
    failPublication(t, ui, plan => plan.kind === 'worktree');
    assert.equal(await ui.command('reviewUncommitted'), 'failed');
    const modeAfterFailure = ui.state.mode;
    repo.git('switch', 'main');
    // Do not send a checkout event: Refresh itself must recover.
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.equal(ui.provider.getDiffPlan().branch, 'main');
    assert.equal(modeAfterFailure, 'uncommitted', 'there is no old branch comparison to offer a base pick for');
});

test('Refresh returns to the empty review state if another window deleted the saved choice', async t => {
    const { repo, ui, registry, next } = await savedPair(t);
    failPublication(t, ui);
    assert.equal(await ui.command('activateReview', next.id), 'failed');
    registry.deleteReview(next.id);
    assert.equal(await ui.command('refreshFiles'), 'failed');
    assert.equal(await ui.command('refreshFiles'), 'failed');
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.match(ui.treeMessage, /No review is open/);
    assert.equal(repo.registry().activeReviewId, undefined);
    assert.ok(!repo.registry().reviews.some(review => review.id === next.id));
});

test('Refresh reads the latest fallback commit after a publication failure', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    repo.git('branch', 'other');
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const next = await registry.createBranchReview('main', 'other', false);
    await ui.activate();
    const tip = repo.commit('new-tip.txt');
    repo.git('branch', '-f', 'other', tip);
    const controller = built('comments/commentController').ReviewCommentController.prototype;
    const load = controller.loadAllThreads;
    let fail = true;
    t.mock.method(controller, 'loadAllThreads', function (plan, ...args) {
        if (fail && plan?.reviewId === next.id) {
            fail = false;
            throw new Error('comment display failed');
        }
        return load.call(this, plan, ...args);
    });
    assert.equal(await ui.command('activateReview', next.id), 'failed');
    assert.equal(repo.registry().reviews.find(review => review.id === next.id).targetCommit, tip);
    repo.git('branch', '-D', 'other');
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.equal(ui.provider.getDiffPlan().targetCommit, tip);
    assert.equal(repo.registry().reviews.find(review => review.id === next.id).targetCommit, tip);
});

for (const refresh of ['refreshComments', 'refreshFiles']) {
    test(`${refresh} does not recreate deleted comments after publication failed`, async t => {
        const { ui, registry, before } = await savedPair(t);
        const comments = registry.getCommentsFilePath(before);
        assert.ok(fs.existsSync(comments));
        failPublication(t, ui);
        ui.vscode.window.showWarningMessage = async () => 'Delete';
        assert.equal(await ui.command('deleteCommentsFile', before.id), 'failed');
        assert.equal(fs.existsSync(comments), false);
        assert.equal(await ui.command(refresh), 'applied');
        assert.equal(fs.existsSync(comments), false);
    });
}

for (const [command, confirmation] of [['deleteReview', 'Delete'], ['clearActiveReview', 'Clear'], ['clearAllReviews', 'Clear all']]) {
    test(`${command} still acts on saved reviews after publication fails`, async t => {
        const { repo, ui, next } = await savedPair(t);
        failPublication(t, ui);
        assert.equal(await ui.command('activateReview', next.id), 'failed');
        ui.vscode.window.showWarningMessage = async () => confirmation;
        assert.equal(await ui.command(command, next.id), 'applied');
        const disk = repo.registry();
        assert.equal(disk.activeReviewId, undefined);
        assert.ok(!disk.reviews.some(review => review.id === next.id));
        if (command === 'clearAllReviews') assert.deepEqual(disk.reviews, []);
    });
}

test('deleting a saved worktree review during its confirmation prevents checkout', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const saved = await registry.createUncommittedReview('main', false);
    await ui.activate();
    const dialog = gate();
    ui.vscode.window.showWarningMessage = async () => { await dialog.wait(); return 'Switch to main'; };
    const picking = ui.command('activateReview', saved.id);
    await dialog.entered;
    registry.deleteReview(saved.id);
    dialog.release();
    assert.equal(await picking, 'failed');
    assert.equal(repo.git('branch', '--show-current'), 'feature');
});

test('a failed checkout publication clears the previous comparison and keeps the saved choice', async t => {
    const { repo, ui } = await savedPair(t);
    failPublication(t, ui, plan => plan.targetBranch === 'other');
    const publishing = observe(t, 'session/reviewSession', 'ReviewSession', 'prepareAndApply')();
    repo.git('switch', '-c', 'other');
    ui.notifyGit();
    await (await publishing).result;
    const disk = repo.registry();
    assert.equal(disk.reviews.find(review => review.id === disk.activeReviewId).targetBranch, 'other');
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.match(ui.treeMessage, /Could not load .*other.* Use Refresh to retry\./);
});

test('Refresh on a moved worktree preserves another window’s saved selection', async t => {
    const { repo, ui, registry, next } = await savedPair(t);
    failPublication(t, ui, plan => plan.kind === 'worktree');
    assert.equal(await ui.command('reviewUncommitted'), 'failed');
    repo.git('switch', 'main');
    assert.equal(registry.setActiveReview(next.id), true);
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.equal(ui.provider.getDiffPlan().branch, 'main');
    assert.equal(repo.registry().activeReviewId, next.id);
});

test('Suggest Change does not write after the original thread has been disposed', async t => {
    const { repo, ui, registry, before, next } = await savedPair(t);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    storage.addThread(before.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' },
        'feature.txt', 0, 0, 'original', 'Reviewer', 'feature.txt');
    await ui.command('refreshComments');
    const thread = ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    assert.ok(thread);
    await ui.openVirtualDocument(thread.uri);
    const dialog = gate();
    t.mock.method(built('views/suggestChangePanel').SuggestChangePanel, 'show', async () => {
        await dialog.wait();
        return 'late suggestion';
    });
    const suggesting = ui.command('suggestChange', { thread, text: '' });
    await dialog.entered;
    assert.equal(await ui.command('activateReview', next.id), 'applied');
    assert.equal(thread.disposed, true);
    dialog.release();
    await suggesting;
    assert.deepEqual(storage.loadCommentsForReview(before.id).threads[0].comments.map(comment => comment.body), ['original']);
    assert.match(ui.notices.at(-1), /Failed to add suggestion: .*no longer displayed/);
});

for (const trigger of ['an in-place reload', 'Refresh Comments', 'a refresh that hides the thread']) {
    test(`Suggest Change keeps the saved thread identity after ${trigger}`, async t => {
        const { repo, ui, registry, before } = await savedPair(t);
        const { StorageService } = built('storage/storageService');
        const storage = new StorageService(registry);
        const saved = storage.addThread(before.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' },
            'feature.txt', 0, 0, 'original', 'Reviewer', 'feature.txt');
        await ui.command('refreshComments');
        const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
        const thread = visible();
        assert.ok(thread);
        await ui.openVirtualDocument(thread.uri);
        const dialog = gate();
        t.mock.method(built('views/suggestChangePanel').SuggestChangePanel, 'show', async () => {
            await dialog.wait();
            return 'late suggestion';
        });
        const suggesting = ui.command('suggestChange', { thread, text: '' });
        await dialog.entered;

        if (trigger === 'an in-place reload') {
            storage.addReplyToThread(before.id, saved.id, 'foreign reply', 'Other reviewer');
            const reloading = observe(t, 'session/reviewSession', 'ReviewSession', 'markCommentsStale')();
            ui.notifyComments(registry.getCommentsFilePath(before));
            assert.equal(await (await reloading).result, 'applied');
        } else if (trigger === 'Refresh Comments') {
            assert.equal(await ui.command('refreshComments'), 'applied');
        } else {
            repo.git('rm', 'feature.txt');
            repo.git('commit', '-m', 'Remove the commented file');
            assert.equal(await ui.command('refreshFiles'), 'applied');
        }
        assert.equal(thread.disposed, true);
        const current = visible();
        if (trigger === 'a refresh that hides the thread') assert.equal(current, undefined);
        else assert.ok(current && current !== thread);
        dialog.release();
        await suggesting;
        const expected = trigger === 'an in-place reload'
            ? ['original', 'foreign reply', 'late suggestion'] : ['original', 'late suggestion'];
        const [stored] = storage.loadCommentsForReview(before.id).threads;
        assert.equal(stored.id, saved.id);
        assert.deepEqual(stored.comments.map(comment => comment.body), expected);
        if (current) assert.deepEqual(current.comments.map(comment => comment.body.value), expected);
    });
}

for (const action of ['submit', 'cancel']) {
    test(`Suggest Change ${action} handles a draft that was saved while the dialog was open`, async t => {
        const { repo, ui, registry, before } = await savedPair(t);
        const file = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'feature.txt');
        const thread = {
            uri: file.commentUri, range: new ui.vscode.Range(0, 0, 0, 0), comments: [],
            disposed: false, dispose() { this.disposed = true; },
        };
        await ui.openVirtualDocument(thread.uri);
        const dialog = gate();
        t.mock.method(built('views/suggestChangePanel').SuggestChangePanel, 'show', async () => {
            await dialog.wait();
            return action === 'submit' ? 'late suggestion' : undefined;
        });
        const suggesting = ui.command('suggestChange', { thread, text: '' });
        await dialog.entered;
        await ui.command('replyComment', { thread, text: 'first comment' });
        const { StorageService } = built('storage/storageService');
        const storage = new StorageService(registry);
        const original = storage.loadCommentsForReview(before.id).threads[0];
        assert.ok(original);
        dialog.release();
        await suggesting;
        const threads = storage.loadCommentsForReview(before.id).threads;
        const expected = action === 'submit' ? ['first comment', 'late suggestion'] : ['first comment'];
        assert.deepEqual(threads.map(thread => thread.id), [original.id]);
        assert.deepEqual(threads[0].comments.map(comment => comment.body), expected);
        assert.equal(thread.disposed, false);
        assert.equal(repo.registry().activeReviewId, before.id);
    });
}

for (const changed of [false, true]) {
    test(`a delayed checkbox event ${changed ? 'is ignored after the endpoint moves' : 'survives an identical comparison refresh'}`, async t => {
        const { repo, ui, before } = await savedPair(t);
        const path = 'feature.txt';
        const oldItem = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === path);
        assert.ok(oldItem);
        if (changed) repo.commit(path, 'a newer version\n');
        assert.equal(await ui.command('refreshFiles'), 'applied');
        const current = ui.provider.getDiffPlan();
        assert.notEqual(current, oldItem.diffPlan);
        assert.equal(current.reviewId, oldItem.diffPlan.reviewId);
        assert.equal(current.targetCommit === oldItem.diffPlan.targetCommit, !changed);
        let treeChanges = 0;
        const listener = ui.provider.onDidChangeTreeData(() => { treeChanges++; });
        ui.check(oldItem);
        listener.dispose();
        assert.deepEqual(repo.registry().reviews.find(review => review.id === before.id).reviewedFiles ?? [], changed ? [] : [path]);
        if (!changed) {
            assert.ok(treeChanges > 0, 'the tree is told to redraw');
            const [files] = ui.provider.getChildren();
            const visible = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === path);
            assert.ok(files && visible);
            assert.equal(visible.checkboxState, ui.vscode.TreeItemCheckboxState.Checked, 'the visible row shows the check');
        }
    });
}

test('a delayed checkbox event cannot mark a file in another comparison', async t => {
    const { repo, ui, next } = await savedPair(t);
    const oldItem = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'feature.txt');
    assert.ok(oldItem);
    assert.equal(await ui.command('activateReview', next.id), 'applied');
    ui.check(oldItem);
    const reviewed = () => repo.registry().reviews.find(review => review.id === next.id).reviewedFiles ?? [];
    assert.deepEqual(reviewed(), []);
    ui.check(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'feature.txt'));
    assert.deepEqual(reviewed(), ['feature.txt']);
});

test('a source save does not recreate deleted comments while the display is blank', async t => {
    const { repo, ui, registry } = await savedPair(t);
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    const id = ui.provider.getDiffPlan().reviewId;
    registry.reloadFromDisk();
    const comments = registry.getCommentsFilePath(registry.getReviewById(id));
    assert.ok(fs.existsSync(comments));
    failPublication(t, ui);
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteCommentsFile', id), 'failed');
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.equal(fs.existsSync(comments), false);
    const refreshing = observe(t, 'session/reviewSession', 'ReviewSession', 'prepareAndApply')();
    repo.write('feature.txt', 'saved\n');
    ui.save(path.join(repo.root, 'feature.txt'));
    assert.equal(await (await refreshing).result, 'applied');
    assert.equal(ui.provider.getDiffPlan().reviewId, id);
    assert.equal(fs.existsSync(comments), false);
});

test('Refresh Comments clears both empty-state labels when the saved review was deleted', async t => {
    const { ui, registry, next } = await savedPair(t, 'other');
    failPublication(t, ui);
    assert.equal(await ui.command('activateReview', next.id), 'failed');
    assert.match(ui.treeMessage, /Could not load .*other.* Use Refresh to retry\./);
    assert.equal(ui.state.compare, 'other');
    registry.deleteReview(next.id);
    assert.equal(await ui.command('refreshComments'), 'applied');
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.match(ui.treeMessage, /No review is open/);
    assert.equal(ui.state.compare, 'feature');
});

test('two delayed checkbox events from replaced rows both show their checks', async t => {
    const { repo, ui, before } = await savedPair(t);
    repo.commit('second.txt', 'second\n');
    assert.equal(await ui.command('refreshFiles'), 'applied');
    const rows = () => ui.provider.getAllFileItems();
    const first = rows().find(item => item.fileChange.filePath === 'feature.txt'); // from the older plan
    assert.equal(await ui.command('refreshFiles'), 'applied'); // an identical refresh
    const second = rows().find(item => item.fileChange.filePath === 'second.txt'); // from the current plan
    assert.ok(first && second);
    ui.check(first); // a late click from the older row redraws every row
    let redrawsForSecond = 0;
    const listener = ui.provider.onDidChangeTreeData(() => { redrawsForSecond++; });
    ui.check(second); // its row was replaced again by that redraw
    listener.dispose();
    assert.ok(redrawsForSecond > 0, 'VS Code is told to redraw the second row too');
    ui.provider.getChildren();
    const visible = path => rows().find(item => item.fileChange.filePath === path).checkboxState;
    assert.equal(visible('feature.txt'), ui.vscode.TreeItemCheckboxState.Checked);
    assert.equal(visible('second.txt'), ui.vscode.TreeItemCheckboxState.Checked);
    const stored = repo.registry().reviews.find(review => review.id === before.id).reviewedFiles ?? [];
    assert.deepEqual([...stored].sort(), ['feature.txt', 'second.txt']);
});

test('delayed checkbox events do not rebuild the tree to check their row', async t => {
    const { ui } = await savedPair(t);
    const stale = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'feature.txt');
    assert.equal(await ui.command('refreshFiles'), 'applied'); // invalidates the cached rows
    const built = t.mock.method(ui.provider, 'createFileItem');
    for (let click = 0; click < 5; click++) ui.check(stale);
    assert.equal(built.mock.callCount(), 0, 'no rows are built inside the handler');
});
