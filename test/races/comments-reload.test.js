'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const watchReload = t => observe(t, 'session/reviewSession', 'ReviewSession', 'reloadStaleComments');

function worktreeThread(storage, plan, file, line = 'number one') {
    return storage.addThread(plan.reviewId, {
        kind: 'worktree', reviewId: plan.reviewId, planId: plan.planId,
        headCommit: plan.headCommit, filePath: file,
    }, file, 0, 0, 'from another window', 'Reviewer', line);
}

for (const scenario of ['new file', 'linked checkout', 'distinct paths', 'mode switch', 'checkbox']) {
    test(`an external comments reload handles ${scenario}`, { timeout: 1900 }, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const linkedRoot = path.join(repo.root, '.git', 'linked');
        const linked = scenario === 'linked checkout';
        const distinct = scenario === 'distinct paths';
        if (linked) {
            repo.git('worktree', 'add', '-b', 'linked', linkedRoot, 'feature');
            fs.writeFileSync(path.join(linkedRoot, 'draft.txt'), 'number one\n');
        } else if (distinct) {
            repo.write('a\nadded::b', 'old\n');
        } else {
            repo.write('base.txt', 'dirty tracked\n');
        }
        await ui.activate();
        if (linked) {
            const switching = observe(t, 'session/reviewSession', 'ReviewSession', 'handleWorktreeSelectionChanged')();
            await ui.message({ type: 'selectWorktree', root: linkedRoot });
            await (await switching).result;
        }
        await ui.command('reviewUncommitted');
        const previous = ui.provider.getDiffPlan();
        const { registry } = seedRegistry(t, repo);
        const { StorageService } = built('storage/storageService');
        const storage = new StorageService(registry);
        const file = distinct ? 'a' : 'draft.txt';
        if (distinct) {
            fs.unlinkSync(path.join(repo.root, 'a\nadded::b'));
            repo.write('b', 'b\n');
        }
        if (!linked) repo.write(file, 'number one\n');
        worktreeThread(storage, previous, file);
        if (linked) repo.git('-C', linkedRoot, 'switch', '--detach', 'main');
        const scan = gate();
        if (scenario === 'mode switch' || scenario === 'checkbox') {
            const git = built('git/gitService').GitService.prototype;
            const original = git.getChangedFiles;
            let first = true;
            t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
                const result = await original.call(this, plan, ...args);
                if (first && plan.kind === 'worktree') { first = false; await scan.wait(); }
                return result;
            });
        }
        const reloading = watchReload(t)();
        ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
        if (scenario === 'mode switch' || scenario === 'checkbox') {
            await scan.entered;
            if (scenario === 'mode switch') await ui.command('reviewActiveBranch');
            else ui.check(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'base.txt'));
            scan.release();
        }
        const reload = await reloading;
        await reload.result;
        const plan = ui.provider.getDiffPlan();
        const projections = reload.receiver.reviewAnchorResolver.getAppliedState().projections;
        if (linked) {
            assert.equal(plan, previous, 'a detached linked checkout cannot publish under the old branch');
            assert.deepEqual(projections, []);
        } else if (scenario === 'mode switch') {
            assert.equal(plan.kind, 'branch');
            assert.equal(ui.state.mode, 'branch');
            assert.equal(repo.registry().activeReviewId, plan.reviewId);
            assert.deepEqual(projections, []);
        } else {
            assert.ok(ui.provider.getAllFilePaths().includes(file));
            if (distinct) assert.deepEqual(ui.provider.getAllFilePaths().sort(), ['a', 'b']);
            assert.equal(projections.find(projection => projection.thread.filePath === file).anchorStatus, 'current');
            if (scenario === 'checkbox') {
                const item = name => ui.provider.getAllFileItems().find(candidate => candidate.fileChange.filePath === name);
                assert.equal(item('base.txt').checkboxState, ui.vscode.TreeItemCheckboxState.Checked);
                ui.check(item(file));
                assert.deepEqual(repo.registry().reviews.find(review => review.id === plan.reviewId).reviewedFiles.sort(), ['base.txt', file]);
            }
        }
    });
}

for (const duringReply of [false, true]) {
    test(`a first local reply includes a foreign reply ${duringReply ? 'after delayed watcher events' : 'immediately'}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const { registry, review } = seedRegistry(t, repo);
        const saved = await review();
        const { StorageService } = built('storage/storageService');
        const foreign = new StorageService(registry);
        const thread = foreign.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt', side: 'modified' },
            'feature.txt', 0, 0, 'initial', 'Reviewer', 'feature.txt');
        const sibling = foreign.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
            'feature.txt', 0, 0, 'sibling', 'Reviewer', 'feature.txt');
        await ui.activate();
        const visibleThread = id => ui.vscode.__createdCommentThreads.find(item => !item.disposed && item.__threadData.threadId === id);
        const bodies = id => visibleThread(id).comments.map(comment => comment.body.value);
        assert.deepEqual(bodies(thread.id), ['initial']);
        foreign.addReplyToThread(saved.id, thread.id, 'foreign', 'Other reviewer');
        foreign.addReplyToThread(saved.id, sibling.id, 'foreign sibling reply', 'Other reviewer');
        await ui.command('replyComment', { thread: visibleThread(thread.id), text: 'local' });
        assert.deepEqual(foreign.loadComments().threads[0].comments.map(comment => comment.body), ['initial', 'foreign', 'local']);
        if (duringReply) {
            // The editor can batch the two filesystem events until after the local write.
            t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
            t.mock.timers.tick(750);
            const reloading = watchReload(t)();
            const file = registry.getCommentsFilePath(saved);
            ui.notifyComments(file);
            ui.notifyComments(file);
            t.mock.timers.tick(400);
            await (await reloading).result;
        }
        assert.deepEqual(bodies(thread.id), ['initial', 'foreign', 'local']);
        assert.deepEqual(bodies(sibling.id), ['sibling', 'foreign sibling reply']);
    });
}

test('a local reply projects a newly merged foreign thread without a watcher event', { timeout: 1800 }, async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    const saved = await review();
    const { StorageService } = built('storage/storageService');
    const foreign = new StorageService(registry);
    const seed = body => foreign.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
        'feature.txt', 0, 0, body, 'Reviewer', 'feature.txt');
    const initial = seed('initial');
    await ui.activate();
    const ready = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshCommentUi');
    const second = seed('new foreign thread');
    const visible = id => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed && thread.__threadData.threadId === id);
    assert.equal(visible(second.id), undefined);
    const mutated = ready();
    await ui.command('replyComment', { thread: visible(initial.id), text: 'local' });
    await mutated;
    if (!visible(second.id)) await ready();
    assert.equal(visible(second.id).comments[0].body.value, 'new foreign thread');
});

test('a virtual worktree document opened during projection uses the displayed bytes for anchors', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.write('draft.txt', 'number one\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    worktreeThread(new StorageService(registry), ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const uri = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri;
    const prepared = gate();
    const resolver = built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
    const original = resolver.prepare;
    t.mock.method(resolver, 'prepare', async function (...args) {
        const projection = await original.apply(this, args);
        await prepared.wait();
        return projection;
    });
    const reloading = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
    await prepared.entered;
    repo.write('draft.txt', 'inserted\nnumber one\n');
    const document = await ui.openVirtualDocument(uri);
    assert.equal(document.getText(), 'inserted\nnumber one\n');
    prepared.release();
    const reload = await reloading;
    await reload.result;
    const [projection] = reload.receiver.reviewAnchorResolver.getAppliedState().projections;
    assert.equal(projection.effectiveStartLine, 1);
    assert.equal(ui.vscode.__createdCommentThreads.find(thread => !thread.disposed).range.start.line, 1);
});

test('a document version supersedes a delayed projection and updates threads, badges and the tool', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.write('draft.txt', 'number one\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    const item = () => ui.provider.getAllFileItems().find(candidate => candidate.fileChange.filePath === 'draft.txt');
    const previousUri = item().rightUri;
    worktreeThread(new StorageService(registry), ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const document = await ui.openVirtualDocument(item().rightUri);
    const previousDocument = await ui.openVirtualDocument(previousUri);
    ui.editVirtualDocument(previousDocument, 'other plan, same file\n');
    assert.equal(item().commentCount, 1);
    const ready = gate();
    const resolver = built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
    const original = resolver.prepare;
    let first = true;
    t.mock.method(resolver, 'prepare', async function (...args) {
        const state = await original.apply(this, args);
        if (first) { first = false; await ready.wait(); }
        return state;
    });
    const reloading = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
    await ready.entered;
    const displayed = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    ui.editVirtualDocument(document, 'no anchor\n');
    assert.equal(displayed(), undefined);
    assert.equal(item().commentCount, 0);
    const payload = async () => JSON.parse((await ui.reviewTool({})).content[0].value).threads[0];
    assert.equal((await payload()).anchorStatus, 'notFound');
    ui.editVirtualDocument(document, 'inserted\nnumber one\n');
    ready.release();
    await (await reloading).result;
    assert.equal(displayed().range.start.line, 1);
    assert.equal(item().commentCount, 1);
    assert.equal(ui.decorations.provideFileDecoration(ui.vscode.Uri.file(path.join(repo.root, 'draft.txt'))).badge, '1');
    assert.equal((await payload()).effectiveStartLine, 1);
});

test('closing a virtual document follows disk, but reopening discards a delayed disk read', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.write('draft.txt', 'number one\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    worktreeThread(new StorageService(registry), ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const uri = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri;
    const line = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed)?.range.start.line;
    const document = await ui.openVirtualDocument(uri);
    ui.editVirtualDocument(document, 'inserted\nnumber one\n');
    assert.equal(line(), 1);
    const nextClose = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument');
    const close = nextClose();
    ui.closeVirtualDocument(document);
    await (await close).result;
    assert.equal(line(), 0);

    const reopened = await ui.openVirtualDocument(uri);
    const delayed = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getWorktreeAnchorBytes;
    let first = true;
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (...args) {
        const result = await original.apply(this, args);
        if (first) { first = false; await delayed.wait(); }
        return result;
    });
    const closing = nextClose();
    ui.closeVirtualDocument(reopened);
    await delayed.entered;
    const latest = await ui.openVirtualDocument(uri);
    ui.editVirtualDocument(latest, 'new\ntext\nnumber one\n');
    delayed.release();
    await (await closing).result;
    assert.equal(line(), 2);
});

test('thread expansion survives an in-place reload and a replacement plan URI', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.write('draft.txt', 'number one\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const saved = worktreeThread(storage, ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const displayed = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    const { Collapsed } = ui.vscode.CommentThreadCollapsibleState;
    displayed().collapsibleState = Collapsed;
    const uri = displayed().uri.toString();
    storage.addReplyToThread(saved.target.reviewId, saved.id, 'foreign', 'Reviewer');
    const reloading = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
    await (await reloading).result;
    assert.equal(displayed().uri.toString(), uri);
    assert.equal(displayed().comments.length, 2);
    assert.equal(displayed().collapsibleState, Collapsed);
    await ui.command('refreshFiles');
    assert.notEqual(displayed().uri.toString(), uri);
    assert.equal(displayed().collapsibleState, Collapsed);
});

test('a reply keeps an unfinished edit in another thread', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    const saved = await review();
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const add = body => storage.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
        'feature.txt', 0, 0, body, 'Reviewer', 'feature.txt');
    const editing = add('initial');
    const replying = add('sibling');
    await ui.activate();
    const visible = id => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed && thread.__threadData.threadId === id);
    const draft = visible(editing.id).comments[0];
    await ui.command('editComment', draft);
    draft.body = new ui.vscode.MarkdownString('unfinished');
    await ui.command('replyComment', { thread: visible(replying.id), text: 'local reply' });
    assert.equal(visible(editing.id).comments[0], draft);
    assert.equal(draft.mode, ui.vscode.CommentMode.Editing);
    assert.equal(draft.body.value, 'unfinished');
    assert.equal(storage.loadCommentsForReview(saved.id).threads[0].comments[0].body, 'initial');

    // A real persisted edit from another window must still replace the old comment.
    const commentId = storage.loadCommentsForReview(saved.id).threads[0].comments[0].id;
    storage.editComment(saved.id, editing.id, commentId, 'foreign edit');
    await ui.command('replyComment', { thread: visible(replying.id), text: 'another reply' });
    assert.equal(visible(editing.id).comments[0].body.value, 'foreign edit');
});

async function openWorktreeComment(t, { linked = false } = {}) {
    const repo = repository(t);
    const ui = editor(t, repo);
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    const root = linked ? path.join(repo.root, '.git', 'linked') : repo.root;
    if (linked) repo.git('worktree', 'add', '-b', 'linked', root, 'feature');
    fs.writeFileSync(path.join(root, 'draft.txt'), 'number one\n');
    await ui.activate();
    if (linked) {
        const selection = observe(t, 'session/reviewSession', 'ReviewSession', 'handleWorktreeSelectionChanged')();
        await ui.message({ type: 'selectWorktree', root });
        await (await selection).result;
    }
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const saved = worktreeThread(storage, ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const uri = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri;
    const document = await ui.openVirtualDocument(uri);
    const session = (await restoring).receiver;
    return { repo, ui, root, document, saved, session, resolver: session.reviewAnchorResolver };
}

test('a reply still uses the editor after a language change reopens the same document', async t => {
    const { ui, document } = await openWorktreeComment(t);
    ui.editVirtualDocument(document, 'inserted\nnumber one\n');
    const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
    ui.closeVirtualDocument(document);
    ui.reopenVirtualDocument(document);
    await (await closing).result;
    const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    assert.equal(visible().range.start.line, 1);
    await ui.command('replyComment', { thread: visible(), text: 'local reply' });
    assert.equal(visible()?.range.start.line, 1);
    assert.equal(visible().comments.at(-1).body.value, 'local reply');
});

test('switching plans retires the closed URI stamp once its disk read settles', async t => {
    const { ui, document, resolver } = await openWorktreeComment(t);
    const reading = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getWorktreeAnchorBytes;
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (target, ...args) {
        if (target.kind === 'worktree') await reading.wait();
        return original.call(this, target, ...args);
    });
    const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
    ui.closeVirtualDocument(document);
    await reading.entered;
    try {
        assert.equal(await ui.command('reviewActiveBranch'), 'applied');
        assert.equal(resolver.documentRevisions.size, 1, 'the in-flight read still owns its stamp');
    } finally {
        reading.release();
    }
    await (await closing).result;
    assert.equal(resolver.documentRevisions.size, 0);
});

test('a suggestion submitted after close resolves against disk before showing an anchor', async t => {
    const { ui, document, saved, resolver } = await openWorktreeComment(t);
    ui.editVirtualDocument(document, 'inserted\nnumber one\n');
    const draft = { uri: document.uri, range: new ui.vscode.Range(1, 0, 1, 0), comments: [], dispose() {} };
    const composer = gate();
    t.mock.method(built('views/suggestChangePanel').SuggestChangePanel, 'show', async () => {
        await composer.wait();
        return 'late suggestion';
    });
    const composing = ui.command('suggestChange', { thread: draft, text: '' });
    await composer.entered;
    const close = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument');
    const closing = close();
    ui.closeVirtualDocument(document);
    await (await closing).result;
    const newProjection = () => resolver.getAppliedState().projections.find(projection => projection.thread.id !== saved.id);
    const locating = close();
    composer.release();
    await composing;
    assert.notEqual(newProjection().effectiveStartLine, 1, 'must not publish the old editor line');
    await (await locating).result;
    assert.equal(newProjection().effectiveStartLine, 0);
    assert.equal(newProjection().thread.sourceAnchor, 'number one');
});

test('an older close read cannot place a suggestion waiting for a newer read', t => checkCloseReadOwnership(t, false));
test('the newer close read places all waiting threads on the same anchor', t => checkCloseReadOwnership(t, true));

async function checkCloseReadOwnership(t, newerFirst) {
    const { repo, ui, document, saved, resolver } = await openWorktreeComment(t);
    ui.editVirtualDocument(document, 'inserted\nnumber one\n');
    const draft = { uri: document.uri, range: new ui.vscode.Range(1, 0, 1, 0), comments: [], dispose() {} };
    const composer = gate();
    t.mock.method(built('views/suggestChangePanel').SuggestChangePanel, 'show', async () => {
        await composer.wait();
        return 'late suggestion';
    });
    const composing = ui.command('suggestChange', { thread: draft, text: '' });
    await composer.entered;
    const reads = [gate(), gate()];
    const git = built('git/gitService').GitService.prototype;
    const original = git.getWorktreeAnchorBytes;
    let index = 0;
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (target, file) {
        const result = await original.call(this, target, file);
        if (target.kind === 'worktree' && file === 'draft.txt') await reads[index++]?.wait();
        return result;
    });
    const nextRead = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument');
    const older = nextRead();
    ui.closeVirtualDocument(document);
    await reads[0].entered;
    repo.write('draft.txt', 'inserted\nnumber one\n');
    const newer = nextRead();
    composer.release();
    await composing;
    await reads[1].entered;
    const line = () => resolver.getAppliedState().projections.find(projection => projection.thread.id !== saved.id).effectiveStartLine;
    try {
        if (newerFirst) {
            reads[1].release();
            await (await newer).result;
        } else {
            reads[0].release();
            await (await older).result;
            assert.equal(line(), undefined);
        }
    } finally {
        reads[0].release();
        reads[1].release();
    }
    await Promise.all([(await older).result, (await newer).result]);
    assert.equal(line(), 1);
    if (newerFirst) assert.deepEqual(resolver.getAppliedState().projections.map(projection => projection.effectiveStartLine), [1, 1]);
}

test('unrelated editor events do not invalidate a prepared worktree anchor', async t => {
    const { ui, resolver } = await openWorktreeComment(t);
    const prepared = gate();
    const prototype = built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
    const prepare = prototype.prepare;
    t.mock.method(prototype, 'prepare', async function (...args) {
        const state = await prepare.apply(this, args);
        await prepared.wait();
        return state;
    });
    const git = built('git/gitService').GitService.prototype;
    const original = git.getWorktreeAnchorBytes;
    let reads = 0;
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (target, file) {
        if (target.kind === 'worktree' && file === 'draft.txt' && ++reads > 1) return undefined;
        return original.call(this, target, file);
    });
    const refreshing = ui.command('refreshFiles');
    await prepared.entered;
    const plan = ui.provider.getDiffPlan();
    const unrelated = built('git/gitService').getDiffDocumentUri({ ...plan.right, planId: randomUUID() },
        'unrelated.txt', 'modified', plan.reviewId, plan.worktreeRoot);
    await ui.openVirtualDocument(unrelated);
    prepared.release();
    assert.equal(await refreshing, 'applied');
    assert.equal(reads, 1);
    assert.equal(resolver.getAppliedState().projections[0].anchorStatus, 'current');
});

for (const changesBytes of [false, true]) {
    test(changesBytes ? 'an equal-metadata annotated rewrite moves the saved anchor'
        : 'touching an annotated file preserves the plan and open thread on foreign reply', async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const file = path.join(repo.root, 'draft.txt');
        repo.write('draft.txt', 'one\ntwo\n');
        if (changesBytes) {
            const stat = fs.promises.lstat;
            t.mock.method(fs.promises, 'lstat', async (name, options) => {
                const result = await stat(name, options);
                if (name === file && options?.bigint) result.ctimeNs = 0n; // Model a coarse filesystem.
                return result;
            });
        }
        const firstTime = new Date(0);
        fs.utimesSync(file, firstTime, firstTime);
        await ui.activate();
        await ui.command('reviewUncommitted');
        const { registry } = seedRegistry(t, repo);
        const storage = new (built('storage/storageService').StorageService)(registry);
        const saved = worktreeThread(storage, ui.provider.getDiffPlan(), 'draft.txt', 'one');
        await ui.command('refreshFiles');
        const plan = ui.provider.getDiffPlan();
        const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
        const document = changesBytes ? undefined : await ui.openVirtualDocument(visible().uri);
        if (changesBytes) repo.write('draft.txt', 'two\none\n');
        const time = changesBytes ? firstTime : new Date(2000);
        fs.utimesSync(file, time, time);
        storage.addReplyToThread(plan.reviewId, saved.id, 'foreign', 'Reviewer');
        const reload = watchReload(t)();
        ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
        await (await reload).result;
        if (changesBytes) {
            assert.equal(ui.provider.getDiffPlan(), plan, 'only the anchor placement changed');
            assert.equal(visible().range.start.line, 1);
        } else {
            assert.equal(ui.provider.getDiffPlan(), plan);
            assert.equal(visible().uri.toString(), document.uri.toString());
        }
        assert.equal(visible().comments.at(-1).body.value, 'foreign');
    });
}

test('a worktree scan leaves a large unannotated file unread', async t => {
    const { repo, ui } = await openWorktreeComment(t);
    const file = path.join(repo.root, 'large.bin');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 64 * 1024 * 1024);
    const stream = fs.createReadStream;
    const stat = fs.promises.lstat;
    const inspected = [];
    t.mock.method(fs, 'createReadStream', (name, ...args) => {
        if (name === file) inspected.push('stream');
        return stream(name, ...args);
    });
    t.mock.method(fs.promises, 'lstat', (name, ...args) => {
        if (name === file) inspected.push('stat');
        return stat(name, ...args);
    });
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.ok(ui.provider.getAllFilePaths().includes('large.bin'));
    assert.deepEqual(inspected, []);
});

test('the first foreign annotation keeps the open comparison and uses the displayed text', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.write('draft.txt', 'one\ntwo\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const plan = ui.provider.getDiffPlan();
    const document = await ui.openVirtualDocument(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri);
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const saved = worktreeThread(storage, plan, 'draft.txt', 'one');
    const reloading = watchReload(t);
    async function reload() {
        const notice = reloading();
        ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
        const call = await notice;
        await call.result;
        return call.receiver.reviewAnchorResolver.getAppliedState().projections[0];
    }
    const projection = await reload();
    assert.equal(ui.provider.getDiffPlan(), plan);
    const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    assert.equal(visible().uri.toString(), document.uri.toString());
    assert.equal(projection.contentHash, undefined);
    assert.equal(visible().range.start.line, 0);

    repo.write('draft.txt', 'two\none\n');
    storage.addReplyToThread(plan.reviewId, saved.id, 'another reply', 'Reviewer');
    await reload();
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.equal(visible().range.start.line, 0, 'the tab still displays the original bytes');
    ui.editVirtualDocument(document, 'two\none\n');
    assert.equal(visible().range.start.line, 1);
});

test('a verification records the hash of the same bytes used for placement', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    repo.write('draft.txt', 'one\ntwo\n');
    await ui.activate();
    const session = (await restoring).receiver;
    await ui.command('reviewUncommitted');
    const plan = ui.provider.getDiffPlan();
    const document = await ui.openVirtualDocument(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri);
    const draft = { uri: document.uri, range: new ui.vscode.Range(0, 0, 0, 0), comments: [], dispose() {} };
    await ui.command('replyComment', { thread: draft, text: 'first local annotation' });
    const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
    ui.closeVirtualDocument(document);
    await (await closing).result;
    const line = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed).range.start.line;
    const hash = () => session.reviewAnchorResolver.getAppliedState().projections[0].contentHash;
    assert.equal(line(), 0);
    repo.write('draft.txt', 'two\none\n');
    let replaced = false;
    mockAnchorReads(t, async (read, file) => {
        const bytes = await read();
        if (!replaced && file === 'draft.txt') {
            replaced = true;
            repo.write('draft.txt', 'one\ntwo\n');
        }
        return bytes;
    });
    await session.handleHeadChanged();
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.equal(line(), 1);
    assert.equal(hash(), require('node:crypto').createHash('sha256').update('two\none\n').digest('hex'));
    await session.handleHeadChanged();
    assert.equal(line(), 0);
    assert.equal(hash(), require('node:crypto').createHash('sha256').update('one\ntwo\n').digest('hex'));
});

test('a failed anchor read leaves only that file unavailable and retries without a comments revision', async t => {
    const { repo, ui, resolver, session } = await openWorktreeComment(t);
    repo.write('other.txt', 'number one\n');
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    worktreeThread(storage, ui.provider.getDiffPlan(), 'other.txt');
    await ui.command('refreshFiles');
    const plan = ui.provider.getDiffPlan();
    let failures = 0;
    mockAnchorReads(t, async (read, file) => {
        if (file === 'draft.txt' && failures++ === 0) throw new Error('transient I/O failure');
        return read();
    });
    const projection = file => resolver.getAppliedState().projections.find(candidate => candidate.thread.filePath === file);
    const before = projection('draft.txt').contentHash;
    repo.write('draft.txt', 'inserted\nnumber one\n');
    repo.write('other.txt', 'inserted\nnumber one\n');
    await session.handleHeadChanged();
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.equal(projection('draft.txt').anchorStatus, 'unavailable');
    assert.equal(projection('draft.txt').contentHash, before);
    assert.equal(projection('other.txt').effectiveStartLine, 1);
    assert.equal(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').commentCount, 0);
    const payload = JSON.parse((await ui.reviewTool({})).content[0].value);
    assert.equal(payload.threads.find(thread => thread.filePath === 'draft.txt').anchorStatus, 'unavailable');
    // A status/refs notice, not another storage revision, retries the failed file.
    const refs = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview')();
    ui.notifyGit();
    await (await refs).result;
    assert.notEqual(projection('draft.txt').contentHash, before);
    assert.equal(projection('draft.txt').effectiveStartLine, 1);
});

test('a failed comment anchor read retries at the same comments revision', async t => {
    const { repo, ui, session, resolver, saved } = await openWorktreeComment(t);
    await ui.command('refreshFiles'); // The active plan's URI is closed.
    const plan = ui.provider.getDiffPlan();
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    let reads = 0;
    mockAnchorReads(t, async (read, file) => {
        if (file === 'draft.txt' && reads++ === 0) throw new Error('transient I/O failure');
        return read();
    });
    storage.addReplyToThread(plan.reviewId, saved.id, 'foreign reply', 'Reviewer');
    const reload = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
    await (await reload).result;
    const projection = () => resolver.getAppliedState().projections[0];
    assert.equal(projection().anchorStatus, 'unavailable');
    assert.equal(projection().thread.comments.at(-1).body, 'foreign reply');
    const revision = session.storageService.getReviewRevision(plan.reviewId);
    await session.markCommentsStale(plan.reviewId);
    assert.equal(session.storageService.getReviewRevision(plan.reviewId), revision);
    assert.equal(projection().effectiveStartLine, 0);
    assert.equal(reads, 2);
});

function mockAnchorReads(t, handle) {
    const git = built('git/gitService').GitService.prototype;
    const read = git.getWorktreeAnchorBytes;
    t.mock.method(git, 'getWorktreeAnchorBytes', function (target, file, ...args) {
        return handle(() => read.call(this, target, file, ...args), file);
    });
}

function pauseAnchorReads(t, file, pauses) {
    let count = 0;
    mockAnchorReads(t, async (read, name) => {
        const bytes = await read();
        if (name === file) await pauses[count++]?.wait();
        return bytes;
    });
    return () => count;
}

for (const order of ['close first', 'HEAD first', 'reopen']) {
    test(`a close and HEAD read publish only the newest placement: ${order}`, async t => {
        const { repo, ui, document, resolver, session } = await openWorktreeComment(t);
        const plan = ui.provider.getDiffPlan();
        const pauses = [gate(), gate()];
        const reads = pauseAnchorReads(t, 'draft.txt', pauses);
        const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
        ui.closeVirtualDocument(document);
        await pauses[0].entered;
        repo.write('draft.txt', 'inserted\nnumber one\n');
        const checking = session.handleHeadChanged();
        const line = () => resolver.getAppliedState().projections[0].effectiveStartLine;
        try {
            await Promise.race([pauses[1].entered, checking]);
            assert.equal(reads(), 2);
            if (order === 'reopen') {
                const reopened = await ui.openVirtualDocument(document.uri);
                ui.editVirtualDocument(reopened, 'editor\nonly\nnumber one\n');
            }
            if (order === 'close first') {
                pauses[0].release();
                await (await closing).result;
                assert.equal(line(), undefined, 'the older read cannot publish while HEAD is reading');
            }
            pauses[1].release();
            await checking;
        } finally {
            pauses[0].release();
            pauses[1].release();
        }
        await (await closing).result;
        assert.equal(line(), order === 'reopen' ? 2 : 1);
        assert.equal(ui.provider.getDiffPlan(), plan);
        if (order === 'reopen') assert.equal(resolver.getAppliedState().projections[0].contentHash, undefined);
    });
}

test('a delayed verification preserves replies, deletions, and same-id anchor edits', async t => {
    const { repo, ui, session, resolver, saved } = await openWorktreeComment(t);
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const plan = ui.provider.getDiffPlan();
    const deleted = worktreeThread(storage, plan, 'draft.txt');
    const edited = worktreeThread(storage, plan, 'draft.txt');
    await ui.command('refreshFiles');
    repo.write('draft.txt', 'another anchor\nnumber one\n');
    const read = gate();
    pauseAnchorReads(t, 'draft.txt', [read]);
    const checking = session.handleHeadChanged();
    await Promise.race([read.entered, checking]);
    try {
        storage.addReplyToThread(plan.reviewId, saved.id, 'concurrent reply', 'Reviewer');
        storage.deleteComment(plan.reviewId, deleted.id, deleted.comments[0].id);
        const latest = storage.loadCommentsForReview(plan.reviewId);
        latest.threads.find(thread => thread.id === edited.id).sourceAnchor = 'another anchor';
        storage.saveCommentsForReview(plan.reviewId, latest);
    } finally {
        read.release();
    }
    await checking;
    const get = id => resolver.getAppliedState().projections.find(projection => projection.thread.id === id);
    assert.equal(get(saved.id).thread.comments.at(-1).body, 'concurrent reply');
    assert.equal(get(deleted.id), undefined);
    assert.equal(get(edited.id).thread.sourceAnchor, 'another anchor');
    assert.notEqual(get(edited.id).effectiveStartLine, 1, 'the result for the previous anchor cannot publish');
    await session.handleHeadChanged();
    assert.equal(get(edited.id).effectiveStartLine, 0);
});

test('a HEAD check keeps a foreign thread merged by a local reply while its placement is pending', async t => {
    const { repo, ui, document, session, resolver, saved } = await openWorktreeComment(t);
    const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
    ui.closeVirtualDocument(document);
    await (await closing).result;
    const plan = ui.provider.getDiffPlan();
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const foreign = worktreeThread(storage, plan, 'draft.txt');
    const pending = gate();
    const prepare = resolver.prepare;
    t.mock.method(resolver, 'prepare', async function (...args) {
        const result = await prepare.apply(this, args);
        if (args[2]?.some(thread => thread.id === foreign.id)) await pending.wait();
        return result;
    });
    const visible = ui.vscode.__createdCommentThreads.find(thread => !thread.disposed && thread.__threadData.threadId === saved.id);
    await ui.command('replyComment', { thread: visible, text: 'merging reply' });
    await pending.entered;
    try {
        await session.handleHeadChanged();
        const merged = resolver.getAppliedState().projections.find(projection => projection.thread.id === foreign.id);
        assert.equal(merged?.effectiveStartLine, 0);
        assert.equal(ui.provider.getDiffPlan(), plan);
    } finally {
        pending.release();
    }
});

test('a HEAD check reads each closed annotated file once and no unannotated files', async t => {
    const { repo, ui, session } = await openWorktreeComment(t);
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const plan = ui.provider.getDiffPlan();
    for (let count = 0; count < 5; count++) worktreeThread(storage, plan, 'draft.txt');
    repo.write('unannotated.txt', 'body\n');
    await ui.command('refreshFiles');
    const counts = new Map();
    mockAnchorReads(t, async (read, name) => {
        counts.set(name, (counts.get(name) ?? 0) + 1);
        return read();
    });
    await session.handleHeadChanged();
    assert.deepEqual([...counts], [['draft.txt', 1]]);
});

test('superseding comment preparation releases completed files before a stalled read returns', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const saved = await registry.createUncommittedReview('feature', false);
    const storage = new (built('storage/storageService').StorageService)(registry);
    for (const file of ['completed.txt', 'stalled.txt']) {
        repo.write(file, 'number one\n');
        worktreeThread(storage, { reviewId: saved.id, headCommit: repo.feature, planId: saved.id }, file);
    }
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const resolver = (await restoring).receiver.reviewAnchorResolver;
    const reading = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getWorktreeAnchorBytes;
    let completed;
    const ready = new Promise(resolve => { completed = resolve; });
    t.mock.method(git, 'getWorktreeAnchorBytes', async function (target, file) {
        if (target.kind === 'worktree' && file === 'stalled.txt') await reading.wait();
        const result = await original.call(this, target, file);
        if (target.kind === 'worktree' && file === 'completed.txt') completed();
        return result;
    });
    const opening = ui.command('reviewUncommitted');
    await Promise.all([reading.entered, ready]);
    try {
        assert.equal(await ui.command('reviewActiveBranch'), 'applied');
        assert.equal(await opening, 'superseded');
        assert.equal(resolver.documentRevisions.size, 0);
    } finally {
        reading.release();
    }
});

for (const problem of ['oversized', 'invalid UTF-8']) {
    test(`an ${problem} worktree file does not block anchors in other files`, async t => {
        const { repo, ui, resolver } = await openWorktreeComment(t);
        const name = 'problem.txt';
        const file = path.join(repo.root, name);
        repo.write(name, 'number one\n');
        let oversizedReads = 0;
        if (problem === 'oversized') {
            fs.truncateSync(file, 600 * 1024 * 1024);
            const read = fs.promises.readFile;
            // Catch an attempted whole-file read without allocating 600 MiB on regression.
            t.mock.method(fs.promises, 'readFile', (target, ...args) => {
                if (target !== file) return read(target, ...args);
                oversizedReads++;
                return Promise.resolve(Buffer.from('number one\n'));
            });
            const open = fs.promises.open;
            t.mock.method(fs.promises, 'open', async (target, ...args) => {
                const handle = await open(target, ...args);
                if (target === file && args[0] === 'r') {
                    t.mock.method(handle, 'read', () => {
                        oversizedReads++;
                        return Promise.resolve({ bytesRead: 0 });
                    });
                }
                return handle;
            });
        } else {
            fs.writeFileSync(file, Buffer.concat([Buffer.from('number '), Buffer.from([0xff]), Buffer.from(' one\n')]));
        }
        const { registry } = seedRegistry(t, repo);
        const storage = new (built('storage/storageService').StorageService)(registry);
        const anchor = problem === 'oversized' ? 'number one' : 'number � one';
        worktreeThread(storage, ui.provider.getDiffPlan(), name, anchor);
        for (const command of ['refreshComments', 'refreshFiles']) {
            assert.equal(await ui.command(command), 'applied');
            const byPath = new Map(resolver.getAppliedState().projections.map(projection => [projection.thread.filePath, projection]));
            assert.equal(oversizedReads, 0, 'oversized file must not reach a data read');
            assert.equal(byPath.get(name).anchorStatus, problem === 'oversized' ? 'unavailable' : 'current');
            assert.equal(byPath.get('draft.txt').effectiveStartLine, 0);
        }
        if (problem !== 'oversized') {
            const document = await ui.openVirtualDocument(ui.provider.getAllFileItems().find(item => item.fileChange.filePath === name).rightUri);
            assert.equal(document.getText(), `${anchor}\n`);
            const opened = resolver.getAppliedState().projections.find(projection => projection.thread.filePath === name);
            assert.equal(opened.effectiveStartLine, 0);
        }
    });
}

test('a refs placement check does not consume a comment notice before its file scan', async t => {
    const { repo, ui, saved } = await openWorktreeComment(t);
    const plan = ui.provider.getDiffPlan();
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const reading = gate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.checkoutState;
    let paused = false;
    t.mock.method(git, 'checkoutState', async function (...args) {
        const state = await original.apply(this, args);
        if (!paused) { paused = true; await reading.wait(); }
        return state;
    });
    const refs = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview')();
    ui.notifyGit();
    await reading.entered;
    repo.write('later.txt', 'untracked\n');
    storage.addReplyToThread(plan.reviewId, saved.id, 'foreign reply', 'Reviewer');
    const comments = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getReviewById(plan.reviewId)));
    reading.release();
    await (await refs).result;
    await (await comments).result;
    assert.ok(ui.provider.getAllFilePaths().includes('later.txt'));
    assert.equal(ui.vscode.__createdCommentThreads.find(thread => !thread.disposed).comments.at(-1).body.value, 'foreign reply');
});

test('a linked checkout notice invalidates its in-flight placement check', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.git('switch', '-c', 'replacement');
    repo.commit('base.txt', 'new branch\nnumber one\n');
    repo.git('switch', 'feature');
    const root = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', root, 'feature');
    fs.writeFileSync(path.join(root, 'base.txt'), 'number one\n');
    await ui.activate();
    const selection = observe(t, 'session/reviewSession', 'ReviewSession', 'handleWorktreeSelectionChanged')();
    await ui.message({ type: 'selectWorktree', root });
    await (await selection).result;
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    worktreeThread(new (built('storage/storageService').StorageService)(registry), ui.provider.getDiffPlan(), 'base.txt');
    await ui.command('refreshFiles');
    const reading = gate();
    let paused = false;
    mockAnchorReads(t, async (read, file) => {
        if (file === 'base.txt' && !paused) { paused = true; await reading.wait(); }
        return read();
    });
    const check = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview');
    const first = check();
    ui.notifyGit();
    await reading.entered;
    repo.git('-C', root, 'switch', '-f', 'replacement');
    ui.notifyGit();
    reading.release();
    const call = await first;
    await call.result;
    const state = call.receiver.reviewAnchorResolver.getAppliedState();
    assert.equal(state.plan.branch, 'linked');
    assert.equal(state.projections[0].effectiveStartLine, 0);
    await (await check()).result;
    assert.equal(ui.provider.getDiffPlan()?.branch, 'replacement');
});

test('a thread on a file that left the diff does not retry the same comment revision', async t => {
    const { repo, ui, resolver, session, saved } = await openWorktreeComment(t);
    fs.unlinkSync(path.join(repo.root, 'draft.txt'));
    await ui.command('refreshFiles');
    assert.equal(resolver.getAppliedState().projections[0].anchorStatus, 'unavailable');
    const scans = t.mock.method(ui.provider, 'prepareRefresh');
    await session.markCommentsStale(saved.target.reviewId);
    assert.equal(scans.mock.callCount(), 0);
});

test('projection verification backs off when its comment revision changes', async t => {
    const { ui, session } = await openWorktreeComment(t);
    await ui.command('refreshFiles');
    const plan = ui.provider.getDiffPlan();
    let changed = false;
    mockAnchorReads(t, async read => {
        if (!changed) { changed = true; session.storageService.markExternalChange(plan.reviewId); }
        return read();
    });
    const delay = gate();
    const waits = [];
    const verify = session.verifyWorktreeProjections;
    t.mock.method(session, 'verifyWorktreeProjections', function (active, shown, work, ...args) {
        t.mock.method(work, 'delay', async ms => { waits.push(ms); await delay.wait(); });
        return verify.call(this, active, shown, work, ...args);
    });
    const checking = session.handleHeadChanged();
    try {
        await Promise.race([delay.entered, checking]);
        assert.deepEqual(waits, [200]);
    } finally {
        delay.release();
    }
    assert.equal(await checking, 'applied');
});

test('linked placement publishes despite status notices during checkout revalidation', async t => {
    const { root, ui, resolver } = await openWorktreeComment(t, { linked: true });
    await ui.command('refreshFiles'); // Verify the closed URI of the new plan.
    fs.writeFileSync(path.join(root, 'draft.txt'), 'inserted\nnumber one\n');
    let readCompleted = false;
    mockAnchorReads(t, async read => {
        const bytes = await read();
        readCompleted = true;
        ui.notifyGit();
        return bytes;
    });
    const git = built('git/gitService').GitService.prototype;
    let revalidations = 0;
    for (const method of ['checkoutState', 'isCheckoutAt']) {
        const check = git[method];
        t.mock.method(git, method, async function (...args) {
            const result = await check.apply(this, args);
            if (readCompleted && (result === true || result === 'match')) {
                revalidations++;
                ui.notifyGit();
            }
            return result;
        });
    }
    const checking = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview')();
    ui.notifyGit();
    assert.equal(await (await checking).result, 'applied');
    assert.ok(revalidations >= 1 && revalidations <= 2);
    assert.equal(resolver.getAppliedState().projections[0].effectiveStartLine, 1);
});

test('a linked checkout outage ends verification and releases another review refresh', async t => {
    const { repo, root, ui, session, resolver } = await openWorktreeComment(t, { linked: true });
    const { registry } = seedRegistry(t, repo);
    const inactive = await registry.createUncommittedReview('main', false);
    await ui.command('refreshFiles'); // Verify the closed URI of the new plan.
    fs.writeFileSync(path.join(root, 'draft.txt'), 'inserted\nnumber one\n');
    const git = built('git/gitService').GitService.prototype;
    const lookup = git.getCurrentBranchAt;
    let unavailable = false;
    t.mock.method(git, 'getCurrentBranchAt', function (worktreeRoot, ...args) {
        if (unavailable && worktreeRoot === root) throw new Error('temporary Git outage');
        return lookup.call(this, worktreeRoot, ...args);
    });
    const firstRead = gate();
    let signalRetry;
    const retry = new Promise(resolve => { signalRetry = resolve; });
    let reads = 0;
    mockAnchorReads(t, async read => {
        if (++reads > 1) signalRetry('retried');
        const bytes = await read();
        if (reads === 1) {
            unavailable = true;
            ui.notifyGit();
            await firstRead.wait();
        }
        return bytes;
    });
    const check = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview');
    const first = check();
    ui.notifyGit();
    await firstRead.entered;
    const checking = (await first).result;
    const coalescedNotice = check();
    const other = session.markCommentsStale(inactive.id);
    firstRead.release();
    assert.equal(await Promise.race([checking, retry]), 'superseded');
    assert.equal(await other, 'applied');
    await (await coalescedNotice).result;
    const line = () => resolver.getAppliedState().projections[0].effectiveStartLine;
    assert.equal(reads, 1, 'no additional anchor reads during the outage');
    assert.equal(line(), 0, 'the unconfirmed placement must not publish');
    unavailable = false;
    const recovery = check();
    ui.notifyGit();
    assert.equal(await (await recovery).result, 'applied');
    assert.equal(reads, 2);
    assert.equal(line(), 1);
});

for (const recoveryNotice of [true, false]) {
    test(`an outage-interrupted comment reload completes ${recoveryNotice ? 'on a recovery notice' : 'without another notice'}`, async t => {
        const { repo, root, ui, document, saved, session, resolver } = await openWorktreeComment(t, { linked: true });
        const { registry } = seedRegistry(t, repo);
        const storage = new (built('storage/storageService').StorageService)(registry);
        const plan = ui.provider.getDiffPlan();
        const refreshes = [];
        ui.onVirtualContentChange(uri => {
            if (uri.toString() === document.uri.toString()) refreshes.push(ui.refreshVirtualDocument(document));
        });
        const reading = gate();
        let paused = false;
        const prepare = resolver.prepare;
        t.mock.method(resolver, 'prepare', async function (...args) {
            const state = await prepare.apply(this, args);
            if (!paused) { paused = true; await reading.wait(); }
            return state;
        });
        const git = built('git/gitService').GitService.prototype;
        const lookup = git.getCurrentBranchAt;
        let unavailable = false;
        t.mock.method(git, 'getCurrentBranchAt', function (worktreeRoot, ...args) {
            if (unavailable && worktreeRoot === root) throw new Error('temporary Git outage');
            return lookup.call(this, worktreeRoot, ...args);
        });
        fs.writeFileSync(path.join(root, 'draft.txt'), 'inserted\nnumber one\n');
        storage.addReplyToThread(plan.reviewId, saved.id, 'foreign reply', 'Reviewer');
        const enqueued = t.mock.method(session, 'markCommentsStale');
        const reload = watchReload(t);
        const initial = reload();
        ui.notifyComments(registry.getCommentsFilePath(registry.getReviewById(plan.reviewId)));
        await reading.entered;
        const check = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview');
        const duringOutage = check();
        unavailable = true;
        ui.notifyGit();
        reading.release();
        assert.equal(await (await initial).result, 'superseded');
        assert.equal(refreshes.length, 0);
        await (await duringOutage).result;
        unavailable = false;
        if (recoveryNotice) {
            const recovered = check();
            ui.notifyGit();
            assert.equal(await (await recovered).result, 'applied');
        } else {
            assert.ok(enqueued.mock.calls.some(call => call.arguments[0] === plan.reviewId && call.arguments[1] >= 2000),
                'silent recovery must have a delayed retry');
            assert.equal(await (await reload()).result, 'applied');
        }
        await Promise.all(refreshes);
        assert.equal(refreshes.length, 1);
        assert.equal(document.getText(), 'inserted\nnumber one\n');
        const [projection] = resolver.getAppliedState().projections;
        assert.equal(projection.effectiveStartLine, 1);
        assert.equal(projection.thread.comments.at(-1).body, 'foreign reply');
        assert.equal(session.appliedCommentsRevisions.get(plan.reviewId), session.storageService.getReviewRevision(plan.reviewId));
    });
}

test('a comment arriving after preparation is placed by the queued notice', async t => {
    const { repo, ui, saved, resolver } = await openWorktreeComment(t);
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const plan = ui.provider.getDiffPlan();
    const prepared = gate();
    const prepare = resolver.prepare;
    let paused = false;
    t.mock.method(resolver, 'prepare', async function (...args) {
        const state = await prepare.apply(this, args);
        if (!paused) { paused = true; await prepared.wait(); }
        return state;
    });
    storage.addReplyToThread(plan.reviewId, saved.id, 'foreign reply', 'Reviewer');
    const reloading = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getActiveReview()));
    const refreshing = ui.command('refreshFiles');
    await prepared.entered;
    const added = worktreeThread(storage, plan, 'draft.txt');
    prepared.release();
    assert.equal(await refreshing, 'applied');
    const projection = () => resolver.getAppliedState().projections.find(item => item.thread.id === added.id);
    assert.equal(projection().anchorStatus, 'unavailable');
    await (await reloading).result;
    assert.equal(projection().effectiveStartLine, 0);
});

test('a growing annotated log stays available and hashes the appended bytes', async t => {
    const { repo, ui, session, resolver } = await openWorktreeComment(t);
    await ui.command('refreshFiles'); // Verify the closed URI of the new plan.
    const file = path.join(repo.root, 'draft.txt');
    const open = fs.promises.open;
    let appends = 0;
    t.mock.method(fs.promises, 'open', async (name, ...args) => {
        const handle = await open(name, ...args);
        if (name === file && args[0] === 'r') {
            const stat = handle.stat.bind(handle);
            t.mock.method(handle, 'stat', async (...options) => {
                const initial = await stat(...options);
                fs.appendFileSync(file, `${'x'.repeat(6500)}\n`);
                appends++;
                return initial;
            });
        }
        return handle;
    });
    for (let check = 1; check <= 2; check++) {
        assert.equal(await session.handleHeadChanged(), 'applied');
        assert.equal(appends, check);
        const [projection] = resolver.getAppliedState().projections;
        assert.equal(projection.effectiveStartLine, 0);
        assert.equal(projection.contentHash, require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    }
});

test('a failed Clear unlocks watcher reload after the registry recovers', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await ui.activate();
    const previous = ui.provider.getDiffPlan();
    const backup = fs.readFileSync(repo.registryPath);
    ui.vscode.window.showWarningMessage = async () => {
        fs.writeFileSync(repo.registryPath, '{');
        return 'Clear';
    };
    await ui.command('clearActiveReview');
    assert.ok(ui.notices.some(message => /registry/i.test(message)));
    assert.equal(ui.provider.getDiffPlan(), previous);
    fs.writeFileSync(repo.registryPath, backup);
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    const review = registry.getActiveReview();
    new StorageService(registry).addThread(review.id, {
        kind: 'git', ref: previous.targetCommit, filePath: 'feature.txt', side: 'modified',
    }, 'feature.txt', 0, 0, 'external', 'Reviewer', 'feature.txt');
    const reloading = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(review));
    const reload = await reloading;
    await reload.result;
    assert.equal(reload.receiver.reviewAnchorResolver.getAppliedState().projections[0].anchorStatus, 'current');
});

/** Interrupt the next comment reload with a linked-checkout outage. */
async function interruptCommentReload(t, env, { duringOutage = () => {} } = {}) {
    const { repo, root, ui, saved, resolver } = env;
    const { registry } = seedRegistry(t, repo);
    const storage = new (built('storage/storageService').StorageService)(registry);
    const plan = ui.provider.getDiffPlan();
    const reading = gate();
    let paused = false;
    const prepare = resolver.prepare;
    t.mock.method(resolver, 'prepare', async function (...args) {
        const state = await prepare.apply(this, args);
        if (!paused) { paused = true; await reading.wait(); }
        return state;
    });
    const git = built('git/gitService').GitService.prototype;
    const lookup = git.getCurrentBranchAt;
    const outage = { on: false };
    t.mock.method(git, 'getCurrentBranchAt', function (worktreeRoot, ...args) {
        if (outage.on && worktreeRoot === root) throw new Error('temporary Git outage');
        return lookup.call(this, worktreeRoot, ...args);
    });
    storage.addReplyToThread(plan.reviewId, saved.id, 'foreign reply', 'Reviewer');
    const initial = watchReload(t)();
    ui.notifyComments(registry.getCommentsFilePath(registry.getReviewById(plan.reviewId)));
    await reading.entered;
    const check = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview');
    const failedCheck = check();
    outage.on = true;
    duringOutage();
    ui.notifyGit();
    reading.release();
    assert.equal(await (await initial).result, 'superseded');
    await (await failedCheck).result;
    outage.on = false;
    return { storage, plan, check };
}

test('the delayed outage retry does nothing once a recovery notice completed the reload', async t => {
    const env = await openWorktreeComment(t, { linked: true });
    const { root, ui, session, saved } = env;
    // A second annotated file stays unavailable (over the read cap), so the
    // review keeps a pending placement after recovery.
    const large = path.join(root, 'large.txt');
    fs.writeFileSync(large, '');
    fs.truncateSync(large, 65 * 1024 * 1024);
    const plan = ui.provider.getDiffPlan();
    const { registry } = seedRegistry(t, env.repo);
    worktreeThread(new (built('storage/storageService').StorageService)(registry), plan, 'large.txt');
    await ui.command('refreshFiles');
    const { check } = await interruptCommentReload(t, env);
    const recovered = check();
    ui.notifyGit();
    assert.equal(await (await recovered).result, 'applied');
    const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed && thread.__threadData?.threadId === saved.id);
    const thread = visible();
    const comment = thread.comments[0];
    await ui.command('editComment', comment);
    comment.body = new ui.vscode.MarkdownString('unfinished edit');
    const reloads = t.mock.method(session, 'reloadStaleComments');
    await new Promise(resolve => setTimeout(resolve, 2300)); // past the 2 s retry
    assert.equal(reloads.mock.callCount(), 0, 'the retry must not run a second full reload');
    assert.equal(thread.disposed, false);
    assert.equal(visible().comments[0].body.value, 'unfinished edit');
});

test('a checkout move during an outage is followed when the delayed retry finds it', async t => {
    const env = await openWorktreeComment(t, { linked: true });
    const { repo, root, ui } = env;
    await interruptCommentReload(t, env, { duringOutage: () => repo.git('-C', root, 'checkout', '-q', '-b', 'moved-away') });
    assert.equal(ui.provider.getDiffPlan()?.branch, 'linked', 'the outage hid the move');
    const deadline = Date.now() + 5000;
    while (ui.provider.getDiffPlan()?.branch !== 'moved-away' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ui.provider.getDiffPlan()?.branch, 'moved-away');
    assert.equal(env.session.interruptedCommentReloads.size, 0);
});

test('a review deleted during the outage retry delay is not recreated by the followed move', async t => {
    const env = await openWorktreeComment(t, { linked: true });
    const { repo, root, ui, session } = env;
    repo.git('branch', 'next', 'feature');
    const { registry } = seedRegistry(t, repo);
    const destination = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    await interruptCommentReload(t, env, { duringOutage: () => repo.git('-C', root, 'switch', '-q', 'next') });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteReview', destination.id), 'applied');
    const nextReviews = () => repo.registry().reviews.filter(review => review.mode === 'uncommitted' && review.branch === 'next');
    assert.equal(nextReviews().length, 0);
    await new Promise(resolve => setTimeout(resolve, 3500)); // past the 2 s retry and its follow
    assert.equal(nextReviews().length, 0, 'the follow honours the deletion');
    assert.notEqual(ui.provider.getDiffPlan()?.branch, 'next');
});

test('an outage interruption in one worktree does not suppress a follow in another', async t => {
    const env = await openWorktreeComment(t, { linked: true });
    const { repo, ui } = env;
    const other = path.join(repo.root, '.git', 'other');
    repo.git('worktree', 'add', '-b', 'other', other, 'feature');
    repo.git('branch', 'next', 'feature');
    const { registry } = seedRegistry(t, repo);
    const destination = await registry.createUncommittedReview('next', false);
    env.session.reviewRegistry.reloadFromDisk();
    await interruptCommentReload(t, env); // worktree A keeps a delayed retry
    const selecting = observe(t, 'session/reviewSession', 'ReviewSession', 'handleWorktreeSelectionChanged')();
    await ui.message({ type: 'selectWorktree', root: other });
    await (await selecting).result;
    repo.git('-C', other, 'switch', '-q', 'next');
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteReview', destination.id), 'applied');
    await new Promise(resolve => setTimeout(resolve, 2300)); // A's retry expires
    const notice = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshMovedBranchReview')();
    ui.notifyGit();
    await (await notice).result;
    assert.equal(ui.provider.getDiffPlan()?.branch, repo.git('-C', other, 'branch', '--show-current').trim(),
        'worktree B shows its own checkout');
});
