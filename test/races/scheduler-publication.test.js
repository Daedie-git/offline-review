'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');
const gitPrototype = () => built('git/gitService').GitService.prototype;

async function setup(t) {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    const initial = await review();
    await ui.activate();
    return { repo, ui, registry, initial, git: built('git/gitService').GitService.prototype };
}

function holdScan(t, git) {
    const held = gate();
    const original = git.getChangedFiles;
    let first = true;
    const scan = t.mock.method(git, 'getChangedFiles', async function (...args) {
        if (first) {
            first = false;
            await held.wait();
        }
        return original.apply(this, args);
    });
    return { ...held, scan };
}

test('a ref move during endpoint verification is checked before any plan publishes', async t => {
    const { repo, ui, initial, git } = await setup(t);
    const held = holdScan(t, git);
    const publications = t.mock.method(ui.provider, 'applyPreparedState');
    const pick = ui.command('activateReview', initial.id);
    await held.entered;
    ui.notifyGit(); // The first notice itself does not move a ref.
    const lookup = git.getCommitHash;
    let moved = false;
    t.mock.method(git, 'getCommitHash', async function (ref, ...args) {
        const result = await lookup.call(this, ref, ...args);
        if (!moved && ref === 'origin/main') {
            moved = true;
            repo.git('update-ref', 'refs/remotes/origin/main', repo.feature);
            ui.notifyGit(); // The verifier has already read the old endpoint.
        }
        return result;
    });
    held.release();
    assert.equal(await pick, 'applied');
    assert.equal(moved, true);
    assert.deepEqual(publications.mock.calls.map(call => call.arguments[0].plan.baseCommit), [repo.feature]);
    assert.equal(held.scan.mock.callCount(), 2, 'only the actual move requires another scan');
});

test('a transient unreadable ref cannot authorize publication of an older plan', async t => {
    const { repo, ui, initial, git } = await setup(t);
    const held = holdScan(t, git);
    const applied = ui.provider.getDiffPlan();
    const publications = t.mock.method(ui.provider, 'applyPreparedState');
    const pick = ui.command('activateReview', initial.id);
    await held.entered;
    repo.git('update-ref', 'refs/remotes/origin/main', repo.feature);
    ui.notifyGit();
    const lookup = git.getCommitHash;
    let fail = true;
    t.mock.method(git, 'getCommitHash', async function (ref, ...args) {
        if (fail && ref === 'origin/main') {
            fail = false;
            throw new Error('temporary failure reading tip');
        }
        return lookup.call(this, ref, ...args);
    });
    held.release();
    assert.equal(await pick, 'failed');
    assert.equal(publications.mock.callCount(), 0);
    assert.equal(ui.provider.getDiffPlan(), applied);
});

test('verification uses the saved commit for a confirmed missing endpoint', async t => {
    const { repo, ui, initial, git } = await setup(t);
    const held = holdScan(t, git);
    const pick = ui.command('activateReview', initial.id);
    await held.entered;
    repo.git('update-ref', '-d', 'refs/remotes/origin/main');
    ui.notifyGit();
    held.release();
    assert.equal(await pick, 'applied');
    assert.equal(ui.provider.getDiffPlan().baseCommit, repo.main);
    assert.equal(held.scan.mock.callCount(), 1);
});

test('a linked worktree that switched branches cannot publish the previous branch’s review', async t => {
    const { repo, ui, registry, git } = await setup(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    const saved = await registry.createUncommittedReview('linked', false);
    await ui.message({ type: 'selectWorktree', root: linked });
    const prior = ui.provider.getDiffPlan();
    const publications = t.mock.method(ui.provider, 'applyPreparedState');
    const held = holdScan(t, git);
    const pick = ui.command('activateReview', saved.id);
    await held.entered;
    repo.git('-C', linked, 'switch', '-c', 'next', 'feature');
    ui.notifyGit(); // The repository notification is status-only in Local.
    held.release();
    assert.equal(await pick, 'failed');
    assert.equal(publications.mock.callCount(), 0);
    assert.equal(ui.provider.getDiffPlan(), prior);
    assert.notEqual(repo.registry().activeReviewId, saved.id);
});

function failBranchLabel(t, git) {
    const original = git.execGit;
    t.mock.method(git, 'execGit', function (args, ...rest) {
        if (args[0] === 'symbolic-ref' && args.at(-1) === 'HEAD') {
            return Promise.reject(Object.assign(new Error('branch label unavailable'), { code: 128 }));
        }
        return original.call(this, args, ...rest);
    });
}

test('an unavailable current-branch label does not block a branch Refresh', async t => {
    const { repo, ui, git } = await setup(t);
    const before = ui.provider.getDiffPlan();
    const tip = repo.commit('tip.txt');
    failBranchLabel(t, git);
    assert.equal(await ui.command('refreshFiles'), 'applied');
    assert.notEqual(ui.provider.getDiffPlan(), before);
    assert.equal(ui.provider.getDiffPlan().targetCommit, tip);
    assert.equal(ui.state.currentBranch, '');
});

test('the selector still publishes branch and worktree lists if the current label is unavailable', async t => {
    const { repo, ui, git } = await setup(t);
    await ui.message({ type: 'requestState' });
    const priorWorktrees = ui.worktreeState;
    repo.git('branch', 'new-option');
    failBranchLabel(t, git);
    await ui.message({ type: 'requestState' });
    assert.ok(ui.branches.includes('new-option'));
    assert.notEqual(ui.worktreeState, priorWorktrees);
    assert.equal(ui.state.currentBranch, '');
});

test('status notices faster than one ref verification do not keep a branch Refresh from resolving', async t => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    const git = built('git/gitService').GitService.prototype;
    const original = git.getCommitHash;
    t.mock.method(git, 'getCommitHash', async function (...args) {
        await sleep(100); // slow ref reads (network filesystem, loaded machine)
        return original.apply(this, args);
    });
    const scan = git.getChangedFiles;
    t.mock.method(git, 'getChangedFiles', async function (...args) { await sleep(100); return scan.apply(this, args); });
    const timer = setInterval(() => ui.notifyGit(), 60);
    let result = 'pending';
    ui.command('refreshFiles').then(value => { result = value; });
    try {
        await sleep(1500);
    } finally {
        clearInterval(timer);
    }
    assert.equal(result, 'applied', 'resolves while status notices keep arriving');
});

test('a linked-worktree switch during the last capped verification is corrected by the follow-up refresh', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    await review();
    const starting = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const session = (await starting).receiver;
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    await ui.message({ type: 'selectWorktree', root: linked });
    await session.scheduler.enqueue('drain', async () => 'applied');
    const saved = await registry.createUncommittedReview('linked', false);
    session.reviewRegistry.reloadFromDisk();
    const scan = gitPrototype().getChangedFiles;
    let first = true;
    const held = gate();
    t.mock.method(gitPrototype(), 'getChangedFiles', async function (...args) {
        const files = await scan.apply(this, args);
        if (first) { first = false; await held.wait(); }
        return files;
    });
    const check = gitPrototype().isCheckoutAt;
    let checks = 0;
    t.mock.method(gitPrototype(), 'isCheckoutAt', async function (...args) {
        const value = await check.apply(this, args);
        checks++;
        if (checks === 3) repo.git('-C', linked, 'switch', '-c', 'next', 'feature');  // moves after the check read Git
        if (checks <= 3) ui.notifyGit();                                                // status-only notice (linked worktree)
        return value;
    });
    const pick = ui.command('activateReview', saved.id);
    await held.entered;
    ui.notifyGit();
    held.release();
    await pick;
    await new Promise(r => setTimeout(r, 1500));
    const shown = ui.provider.getDiffPlan();
    assert.equal(shown?.kind, 'worktree');
    assert.equal(shown?.branch, 'next', 'the follow-up refresh follows the linked checkout');
});

test('steady status notices cannot postpone the refresh that corrects a moved base ref', async t => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { review } = seedRegistry(t, repo, { base: 'origin/main' });
    await review();
    await ui.activate();
    const before = ui.provider.getDiffPlan();
    assert.equal(before?.kind, 'branch');
    repo.git('update-ref', 'refs/remotes/origin/main', 'feature'); // a fetch moved the base
    const timer = setInterval(() => ui.notifyGit(), 100); // status traffic that never pauses
    try {
        await sleep(2800);
        assert.notEqual(ui.provider.getDiffPlan()?.baseCommit, before.baseCommit,
            'the moved base is followed within the maximum wait');
    } finally {
        clearInterval(timer);
    }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
test('an inactive uncommitted review deleted during its checkout follow stays deleted', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const saved = await registry.createUncommittedReview('main', false);
    await ui.activate();
    await ui.command('reviewUncommitted');                        // uncommitted on feature
    const git = built('git/gitService').GitService.prototype;
    const scan = git.getChangedFiles;
    const held = gate();
    let first = true;
    t.mock.method(git, 'getChangedFiles', async function (...args) {
        if (first && args[0].branch === 'main') { first = false; await held.wait(); }
        return scan.apply(this, args);
    });
    repo.git('switch', 'main');
    ui.notifyGit();
    await held.entered;                                           // checkout follow is opening main's review
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    assert.equal(await ui.command('deleteReview', saved.id), 'applied');
    held.release();
    await sleep(300);
    const mainReviews = () => repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'main').length;
    assert.equal(mainReviews(), 0);
    await sleep(1500);                                            // the refs check runs
    assert.equal(mainReviews(), 0, 'the follow-up refs check does not recreate it');
    assert.equal(ui.provider.getDiffPlan()?.branch, 'feature');
});

test('an unreadable linked checkout during the follow-up check keeps the plan and open diffs', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    await review();
    const starting = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const session = (await starting).receiver;
    const linked = path.join(repo.root, '.git', 'linked-unknown');
    repo.git('worktree', 'add', '-b', 'linked-unknown', linked, 'main');
    await ui.message({ type: 'selectWorktree', root: linked });
    await session.scheduler.enqueue('drain', async () => 'applied');
    const saved = await registry.createUncommittedReview('linked-unknown', false);
    session.reviewRegistry.reloadFromDisk();
    assert.equal(await ui.command('activateReview', saved.id), 'applied');
    const plan = ui.provider.getDiffPlan();
    assert.equal(plan?.kind, 'worktree');
    // symbolic-ref failed once: the boolean check reports false, the
    // tri-state check reports unknown.
    t.mock.method(gitPrototype(), 'isCheckoutAt', async () => false);
    if (gitPrototype().checkoutState) {
        t.mock.method(gitPrototype(), 'checkoutState', async () => 'unknown');
    }
    ui.notifyGit();
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(ui.provider.getDiffPlan(), plan, 'the same plan object: open diffs still take comments');
});

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function linkedReviewSetup(t) {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const starting = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const session = (await starting).receiver;
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    await ui.message({ type: 'selectWorktree', root: linked });
    await session.scheduler.enqueue('drain', async () => 'applied');
    await ui.command('reviewUncommitted');
    return { repo, ui, registry, session, linked };
}

test('the selected linked worktree is removed externally', async t => {
    const { repo, ui, session, linked } = await linkedReviewSetup(t);
    assert.equal(ui.provider.getDiffPlan()?.worktreeRoot, linked);
    repo.git('worktree', 'remove', '--force', linked);
    ui.notifyGit();                                   // the local repository reports a status change
    await pause(2500);
    assert.notEqual(session.gitService.getSelectedWorktreeRoot(), linked, 'falls back to Local');
    assert.notEqual(ui.provider.getDiffPlan()?.worktreeRoot, linked);
});

test('a linked review deleted during a pending linked follow stays deleted', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();                                   // refs follow is pending (debounced)
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(1500);
    const count = repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'next').length;
    assert.equal(count, 0, 'the pending linked follow does not recreate it');
    // Later notices with the same checkout (a save and status traffic) are
    // not a new premise either.
    ui.save(path.join(linked, 'touched.txt'));
    ui.notifyGit();
    await pause(1500);
    ui.notifyGit();
    await pause(1500);
    const later = repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'next').length;
    assert.equal(later, 0, 'nor do later follows of the same checkout');
});

test('a failed saved-branch pick still lets the shown review follow a local checkout', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    const branchReview = await review();
    await ui.activate();
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    assert.equal(ui.provider.getDiffPlan()?.kind, 'worktree');
    registry.reloadFromDisk?.();
    const held = gate();
    const scan = gitPrototype().getChangedFiles;
    let branchReadsFail = true;
    t.mock.method(gitPrototype(), 'getChangedFiles', async function (...args) {
        if (branchReadsFail && args[0]?.kind === 'branch') {
            await held.wait();
            throw new Error('comparison read failed');
        }
        return scan.apply(this, args);
    });
    const pick = ui.command('activateReview', branchReview.id);
    await held.entered;
    repo.git('switch', 'main');
    ui.notifyGit();
    held.release();
    assert.notEqual(await pick, 'applied');
    branchReadsFail = false;
    await pause(1200);
    const shown = ui.provider.getDiffPlan();
    assert.equal(shown?.kind, 'worktree');
    assert.equal(shown?.branch, 'main', 'the uncommitted review followed the checkout');
});

test('deleting an old review does not block a later linked switch to that branch', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const starting = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const session = (await starting).receiver;
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'main');
    await ui.message({ type: 'selectWorktree', root: linked });
    await session.scheduler.enqueue('drain', async () => 'applied');
    await ui.command('reviewUncommitted');                    // uncommitted on 'linked'
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', old.id);                  // cleanup, no follow pending
    await pause(1500);
    repo.git('-C', linked, 'switch', 'next');                  // much later, in the linked worktree
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next', 'the later linked switch is followed');
});

test('reconciling a checkout after a failed pick keeps another window\'s newer selection', async t => {
    const repo = repository(t);
    repo.trackMain();
    const ui = editor(t, repo);
    const { registry, review } = seedRegistry(t, repo, { base: 'origin/main' });
    const branchReview = await review();
    await ui.activate();
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    repo.git('branch', 'foreign-choice', 'feature');
    const foreign = await registry.createUncommittedReview('foreign-choice', false);
    const held = gate();
    const scan = gitPrototype().getChangedFiles;
    let branchReadsFail = true;
    t.mock.method(gitPrototype(), 'getChangedFiles', async function (...args) {
        if (branchReadsFail && args[0]?.kind === 'branch') {
            await held.wait();
            throw new Error('comparison read failed');
        }
        return scan.apply(this, args);
    });
    const pick = ui.command('activateReview', branchReview.id);
    await held.entered;
    repo.git('switch', 'main');
    ui.notifyGit();
    const { ReviewRegistry } = built('services/reviewRegistry');
    new ReviewRegistry({ async getCommitHash() { return 'a'.repeat(40); } }, repo.root)
        .setActiveReview(foreign.id); // another window picks a review meanwhile
    held.release();
    await pick;
    branchReadsFail = false;
    await pause(1200);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'main', 'this window still follows the checkout');
    assert.equal(repo.registry().activeReviewId, foreign.id, 'the other window\'s choice is kept');
});

test('a deletion during an unrelated pending status check does not block a later switch', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    ui.notifyGit(); // an unrelated status check is pending; the worktree is on 'linked'
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', old.id);
    await pause(1500);
    repo.git('-C', linked, 'switch', 'next'); // later, a deliberate switch
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next');
});

test('a round trip through the shown branch ends a deletion exclusion', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit(); // follow pending against 'next'
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(1500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'linked', 'the deleted review is not recreated');
    repo.git('-C', linked, 'switch', 'linked'); // back to the shown branch
    ui.notifyGit();
    await pause(2500);
    repo.git('-C', linked, 'switch', 'next'); // and to next again, same commit
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next', 'the round trip was a new premise');
});

test('a deletion exclusion does not refuse a replacement created by another window', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(1500);
    const { ReviewRegistry } = built('services/reviewRegistry');
    const replacement = await new ReviewRegistry({ async getCommitHash() { return 'a'.repeat(40); } }, repo.root)
        .createUncommittedReview('next', false); // another window
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.reviewId, replacement.id);
});

test('a confirmed Delete is not abandoned by a newer request', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit(); // a follow is pending, so the premise is read
    const branchRead = gitPrototype().getCurrentBranch;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        await pause(50);
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    const deleting = ui.command('deleteReview', next.id);
    await pause(10);
    void ui.command('refreshComments'); // a quick newer click
    await deleting;
    assert.equal(repo.registry().reviews.some(review => review.id === next.id), false, 'it was deleted');
});

test('a transient read at deletion still keeps a pending follow from recreating the review', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    const branchRead = gitPrototype().getCurrentBranch;
    let failOnce = true;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        if (failOnce) { failOnce = false; throw new Error('index.lock'); }
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(2000);
    const recreated = repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'next').length;
    assert.equal(recreated, 0);
});

test('a round trip through a branch with an existing review ends a deletion exclusion', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    repo.git('branch', 'third', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    await registry.createUncommittedReview('third', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(1500);
    repo.git('-C', linked, 'switch', 'third'); // a saved review exists for third
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'third');
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next', 'the round trip was a new premise');
});

test('a request during a slow deletion premise read cannot let a pending follow recreate the review', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const starting = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const session = (await starting).receiver;
    assert.equal(await ui.command('reviewUncommitted'), 'applied'); // on 'feature'
    const mainReview = await registry.createUncommittedReview('main', false);
    session.reviewRegistry.reloadFromDisk();
    const hash = gitPrototype().getCommitHash;
    t.mock.method(gitPrototype(), 'getCommitHash', async function (...args) {
        if (args[0] === 'HEAD') await pause(150); // slow premise read
        return hash.apply(this, args);
    });
    repo.git('switch', 'main');
    ui.notifyGit(); // checkout follow and refs check pending
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    const deleting = ui.command('deleteReview', mainReview.id);
    await pause(20);
    void ui.command('refreshComments'); // revokes the Delete during its premise read
    await deleting;
    await pause(2000);
    const mainReviews = repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'main');
    assert.equal(mainReviews.length, 0, 'deleted and not recreated');
});

test('a slow deletion premise does not suppress a checkout made after the deletion', async t => {
    // Known limit: a switch to the deleted branch before the follow pending
    // at the deletion has run (during a slow premise read, or within the
    // sub-second follow debounce after Delete) is indistinguishable from
    // status noise on the same checkout, such as the deletion's own file
    // removal, and stays excluded until another branch or HEAD is observed.
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    ui.notifyGit(); // an unrelated follow is pending; the worktree is on 'linked'
    const branchRead = gitPrototype().getCurrentBranch;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        await pause(300); // the premise read is slow
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', old.id);
    t.mock.restoreAll();
    repo.git('-C', linked, 'switch', 'next'); // a deliberate switch after the deletion
    ui.notifyGit();
    await pause(3000);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next');
});

test('observing a detached HEAD ends an uncertain deletion exclusion', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', '--detach');
    ui.notifyGit();
    const branchRead = gitPrototype().getCurrentBranch;
    let failOnce = true;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        if (failOnce) { failOnce = false; throw new Error('index.lock'); } // unreadable at deletion
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', old.id);
    await pause(2000); // a follow observes the detached HEAD
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next');
});

async function deleteDuringLinkedFollow(t, { duringRead } = {}) {
    const context = await linkedReviewSetup(t);
    const { repo, ui, registry, session, linked } = context;
    repo.git('branch', 'next', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit(); // the follow for 'next' is pending
    const branchRead = gitPrototype().getCurrentBranch;
    let firstRead = true;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        if (firstRead) {
            firstRead = false;
            if (duringRead) await duringRead();
        }
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    const deleting = ui.command('deleteReview', next.id);
    return { ...context, deleting, nextReviews: () => repo.registry().reviews.filter(r => r.mode === 'uncommitted' && r.branch === 'next').length };
}

test('a status notice during the deletion premise read keeps the exclusion', async t => {
    let ui;
    const context = await deleteDuringLinkedFollow(t, { duringRead: async () => { ui.notifyGit(); } });
    ui = context.ui;
    await context.deleting;
    await pause(1500);
    assert.equal(context.nextReviews(), 0, 'the pending follow does not recreate it');
    ui.notifyGit();
    await pause(1500);
    assert.equal(context.nextReviews(), 0, 'nor does the next notice on the same checkout');
});

test('a failed deletion premise read keeps excluding later notices on the same checkout', async t => {
    const context = await deleteDuringLinkedFollow(t, { duringRead: async () => { throw new Error('index.lock'); } });
    await context.deleting;
    await pause(1500);
    assert.equal(context.nextReviews(), 0);
    context.ui.notifyGit();
    await pause(1500);
    assert.equal(context.nextReviews(), 0);
});

test('Refresh Comments during a Delete does not drop the exclusion owed to a queued follow', async t => {
    let ui;
    const context = await deleteDuringLinkedFollow(t, {
        duringRead: async () => { void ui.command('refreshComments'); await pause(20); },
    });
    ui = context.ui;
    await context.deleting;
    await pause(1500);
    assert.equal(context.nextReviews(), 0);
});

test('a deletion on another branch than the checkout reads no HEAD', async t => {
    const { repo, ui, registry, session } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    ui.notifyGit(); // an unrelated follow is pending; the worktree is on 'linked'
    let headReads = 0;
    const hash = gitPrototype().getCommitHash;
    t.mock.method(gitPrototype(), 'getCommitHash', async function (...args) {
        if (args[0] === 'HEAD') headReads++;
        return hash.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    const before = headReads;
    await ui.command('deleteReview', old.id);
    assert.equal(headReads, before, 'the branch mismatch settles it');
});

test('an explicit open on another branch ends an old deletion exclusion', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    repo.git('branch', 'third', 'feature');
    const next = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', next.id);
    await pause(1500);
    repo.git('-C', linked, 'switch', 'third');
    assert.equal(await ui.command('reviewUncommitted'), 'applied'); // explicit open observes 'third'
    repo.git('-C', linked, 'switch', 'next');
    ui.notifyGit();
    await pause(2500);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next');
});

test('a premise read that finds another branch ends the exclusion despite notices during it', async t => {
    const { repo, ui, registry, session, linked } = await linkedReviewSetup(t);
    repo.git('branch', 'next', 'feature');
    const old = await registry.createUncommittedReview('next', false);
    session.reviewRegistry.reloadFromDisk();
    ui.notifyGit(); // a follow is pending; the worktree stays on 'linked'
    const branchRead = gitPrototype().getCurrentBranch;
    let firstRead = true;
    t.mock.method(gitPrototype(), 'getCurrentBranch', async function (...args) {
        if (firstRead) { firstRead = false; ui.notifyGit(); } // status-only notice during the read
        return branchRead.apply(this, args);
    });
    ui.vscode.window.showWarningMessage = async () => 'Delete';
    await ui.command('deleteReview', old.id);
    t.mock.restoreAll();
    repo.git('-C', linked, 'switch', 'next'); // strictly after Delete returned
    ui.notifyGit();
    await pause(3000);
    assert.equal(ui.provider.getDiffPlan()?.branch, 'next');
});
