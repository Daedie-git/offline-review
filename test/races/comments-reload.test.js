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
    const original = git.getFileContentResult;
    let first = true;
    t.mock.method(git, 'getFileContentResult', async function (...args) {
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

async function openWorktreeComment(t) {
    const repo = repository(t);
    const ui = editor(t, repo);
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    repo.write('draft.txt', 'number one\n');
    await ui.activate();
    await ui.command('reviewUncommitted');
    const { registry } = seedRegistry(t, repo);
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const saved = worktreeThread(storage, ui.provider.getDiffPlan(), 'draft.txt');
    await ui.command('refreshFiles');
    const uri = ui.provider.getAllFileItems().find(item => item.fileChange.filePath === 'draft.txt').rightUri;
    const document = await ui.openVirtualDocument(uri);
    const session = (await restoring).receiver;
    return { repo, ui, document, saved, session, resolver: session.reviewAnchorResolver };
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
    const original = git.getFileContentResult;
    t.mock.method(git, 'getFileContentResult', async function (target, ...args) {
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
    const original = git.getFileContentResult;
    let index = 0;
    t.mock.method(git, 'getFileContentResult', async function (target, file) {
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
    const original = git.getFileContentResult;
    let reads = 0;
    t.mock.method(git, 'getFileContentResult', async function (target, file) {
        if (target.kind === 'worktree' && file === 'draft.txt' && ++reads > 1) return { status: 'unavailable' };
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
            assert.notEqual(ui.provider.getDiffPlan(), plan, 'a byte change requires a fresh comparison');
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

test('the first foreign annotation keeps the open comparison and records a hash baseline', async t => {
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
        await (await notice).result;
    }
    await reload();
    assert.equal(ui.provider.getDiffPlan(), plan);
    const visible = () => ui.vscode.__createdCommentThreads.find(thread => !thread.disposed);
    assert.equal(visible().uri.toString(), document.uri.toString());
    assert.match(ui.provider.getPreparedState().files.find(file => file.filePath === 'draft.txt').contentHash, /^[0-9a-f]{64}$/);

    repo.write('draft.txt', 'two\none\n');
    storage.addReplyToThread(plan.reviewId, saved.id, 'another reply', 'Reviewer');
    await reload();
    assert.notEqual(ui.provider.getDiffPlan(), plan, 'a later byte change is compared with the newly learned baseline');
    assert.equal(visible().range.start.line, 1);
});

test('learning a local annotation baseline reprojects the closed file without replacing its plan', async t => {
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
    const hash = () => ui.provider.getPreparedState().files.find(file => file.filePath === 'draft.txt').contentHash;
    assert.equal(line(), 0);
    assert.equal(hash(), undefined);
    repo.write('draft.txt', 'two\none\n');
    await session.handleHeadChanged();
    assert.equal(ui.provider.getDiffPlan(), plan);
    assert.equal(line(), 1);
    assert.match(hash(), /^[0-9a-f]{64}$/);
});

test('a transient hash failure preserves the last baseline until the next HEAD check', async t => {
    const { repo, ui, document, resolver, session } = await openWorktreeComment(t);
    const closing = observe(t, 'comments/reviewAnchorResolver', 'ReviewAnchorResolver', 'refreshClosedDocument')();
    ui.closeVirtualDocument(document);
    await (await closing).result;
    const head = observe(t, 'session/reviewSession', 'ReviewSession', 'refreshHead');
    const reading = fs.createReadStream;
    let failed = false;
    t.mock.method(fs, 'createReadStream', (file, ...args) => {
        if (!failed && file === path.join(repo.root, 'draft.txt')) {
            failed = true;
            throw Object.assign(new Error('transient I/O failure'), { code: 'EIO' });
        }
        return reading(file, ...args);
    });
    const plan = ui.provider.getDiffPlan();
    const hash = () => ui.provider.getPreparedState().files.find(file => file.filePath === 'draft.txt').contentHash;
    const before = hash();
    repo.write('draft.txt', 'inserted\nnumber one\n');
    await session.handleHeadChanged();
    assert.equal(failed, true);
    assert.equal(hash(), before);
    assert.equal(ui.provider.getDiffPlan(), plan);
    const next = head();
    ui.notifyGit();
    await (await next).result;
    assert.notEqual(ui.provider.getDiffPlan(), plan);
    assert.notEqual(hash(), before);
    assert.equal(resolver.getAppliedState().projections[0].effectiveStartLine, 1);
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
    const original = git.getFileContentResult;
    let completed;
    const ready = new Promise(resolve => { completed = resolve; });
    t.mock.method(git, 'getFileContentResult', async function (target, file) {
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
