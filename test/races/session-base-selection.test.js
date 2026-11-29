'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');
const { raceSession } = require('../helpers/raceSession');

const observeBase = t => observe(t, 'session/reviewSession', 'ReviewSession', 'handleBaseSelected');
async function select(ui, observed, branch) {
    const selection = observed();
    await ui.message({ type: 'selectBase', branch });
    await (await selection).result;
}

for (const outcome of ['success', 'failure', 'deleted']) {
    test(`a deferred base selection settles after ${outcome === 'success' ? 'two retries' : outcome === 'failure' ? 'a Git failure' : 'its review is deleted'}`, async t => {
        const main = { id: 'a', mode: 'branch', baseBranch: 'main', targetBranch: 'feature' };
        const next = { ...main, id: 'b', baseBranch: 'next' };
        const plan = (review, targetCommit) => ({ ...review, kind: 'branch', reviewId: review.id, targetCommit });
        let scans = 0;
        const fixture = raceSession(t, {
            branch: 'feature', reviews: [main, next], initial: main, initialPlan: plan(main, 'before'),
            async prepare(review, invalidate) {
                if (review === next) {
                    scans++;
                    if (scans <= (outcome === 'success' ? 6 : 3)) invalidate();
                    else if (outcome === 'failure') throw new Error('transient Git scan failure');
                }
                return { plan: plan(review, 'after'), files: [] };
            },
        });
        fixture.session.gitService.getCommitHash = async () => 'after';
        const delayed = observe(t, 'session/requestScheduler', 'Ownership', 'delay')();
        const selected = fixture.select('next');
        const head = outcome === 'success' ? fixture.session.handleHeadChanged() : undefined;
        await delayed;
        if (outcome === 'deleted') fixture.delete(next.id);
        assert.equal(await selected, outcome === 'success' ? 'applied' : 'failed');
        await head;
        const expected = outcome === 'success' ? 'next' : 'main';
        assert.equal(fixture.active.baseBranch, expected);
        assert.equal(fixture.plan.baseBranch, expected);
        assert.equal(fixture.base, expected);
        assert.equal(fixture.preference, expected);
        assert.equal(scans, { success: 7, failure: 4, deleted: 3 }[outcome]);
        if (outcome === 'success') assert.equal(fixture.plan.targetCommit, 'after');
    });
}

for (const sameBase of [false, true]) {
    test(`a failing base pick preserves ${sameBase ? 'another window’s choice of the same base' : 'a different base chosen by another window'}`, {
        todo: sameBase && 'limitation: same-base cross-window preference rollback',
    }, async t => {
        const repo = repository(t);
        repo.trackMain();
        repo.git('branch', 'other', 'main');
        repo.git('branch', 'next', 'main');
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        await ui.activate();
        const blocked = gate();
        const git = built('git/gitService').GitService.prototype;
        const original = git.getCommitHash;
        t.mock.method(git, 'getCommitHash', async function (ref, ...args) {
            if ((ref === 'next' && !sameBase) || (ref === 'feature' && sameBase)) {
                await blocked.wait();
                throw new Error('base comparison lost a ref');
            }
            return original.call(this, ref, ...args);
        });
        const pending = select(ui, observeBase(t), 'next');
        await blocked.entered;
        const other = seedRegistry(t, repo).registry;
        const winningBase = sameBase ? 'next' : 'origin/main';
        await other.createBranchReview(winningBase, 'other');
        blocked.release();
        await pending;
        const disk = repo.registry();
        assert.equal(ui.state.base, 'main');
        assert.equal(disk.reviews.find(review => review.id === disk.activeReviewId).targetBranch, 'other');
        assert.equal(disk.preferredBaseBranch, winningBase);
    });
}

for (const targetDeleted of [false, true]) {
    test(`a base pick keeps the saved target ${targetDeleted ? 'using its fallback SHA after deletion' : 'when another branch is checked out'}`, {
        todo: targetDeleted && 'limitation: a base change cannot reuse a deleted target’s fallback SHA',
    }, async t => {
        const repo = repository(t);
        repo.trackMain();
        await seedRegistry(t, repo).review();
        repo.git('switch', '-c', 'other', 'main');
        if (targetDeleted) repo.git('branch', '-D', 'feature');
        const ui = editor(t, repo);
        await ui.activate();
        assert.equal(ui.provider.getDiffPlan().targetCommit, repo.feature);
        await select(ui, observeBase(t), 'origin/main');
        const plan = ui.provider.getDiffPlan();
        assert.equal(plan.targetBranch, 'feature');
        assert.equal(plan.targetCommit, repo.feature);
        assert.equal(plan.baseBranch, 'origin/main');
        assert.equal(ui.state.base, 'origin/main');
    });
}

for (const latest of ['main', 'origin/main']) {
    test(`the newer base pick (${latest}) wins over an older blocked selection`, async t => {
        const repo = repository(t);
        repo.trackMain();
        repo.git('branch', 'old-pick', 'main');
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        await ui.activate();
        const blocked = gate();
        const git = built('git/gitService').GitService.prototype;
        const original = git.getChangedFiles;
        t.mock.method(git, 'getChangedFiles', async function (plan, ...args) {
            if (plan.baseBranch === 'old-pick') {
                await blocked.wait();
                if (latest === 'origin/main') throw new Error('old selection failed');
            }
            return original.call(this, plan, ...args);
        });
        const selected = observeBase(t);
        const first = select(ui, selected, 'old-pick');
        await blocked.entered;
        await select(ui, selected, latest);
        blocked.release();
        await first;
        assert.equal(ui.provider.getDiffPlan().baseBranch, latest);
        assert.equal(ui.state.base, latest);
        assert.equal(repo.registry().preferredBaseBranch, latest);
    });
}

for (const switchModes of [false, true]) {
    test(`an unrelated base rolls back${switchModes ? ' and does not reappear after switching modes' : ''}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        repo.git('branch', 'disjoint', repo.git('commit-tree', repo.git('rev-parse', 'main^{tree}'), '-m', 'unrelated root'));
        await ui.activate();
        await select(ui, observeBase(t), 'disjoint');
        if (switchModes) {
            await ui.command('reviewUncommitted');
            await ui.command('reviewActiveBranch');
        }
        assert.equal(ui.provider.getDiffPlan().baseBranch, 'main');
        assert.equal(ui.state.base, 'main');
        assert.equal(repo.registry().preferredBaseBranch, 'main');
    });
}

test('a deleted base still labels the comparison restored from its SHA', async t => {
    const repo = repository(t);
    repo.git('branch', 'old-release', 'main');
    const ui = editor(t, repo);
    await seedRegistry(t, repo, { base: 'old-release' }).review();
    repo.git('branch', '-D', 'old-release');
    const session = built('session/reviewSession').ReviewSession.prototype;
    const selected = t.mock.method(session, 'handleBaseSelected');
    await ui.activate();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.provider.getDiffPlan().baseBranch, 'old-release');
    assert.equal(ui.state.base, 'old-release');
    assert.equal(repo.registry().preferredBaseBranch, 'old-release');
    assert.equal(ui.branches.includes('old-release'), false);
    // The state request must not emit a base selection.
    assert.equal(selected.mock.callCount(), 0);
});

test('startup without cached remote HEAD compares against the local upstream', async t => {
    const repo = repository(t);
    repo.trackMain({ symbolic: false });
    repo.git('update-ref', 'refs/remotes/origin/main', repo.feature);
    repo.commit('only-in-feature.txt');
    const ui = editor(t, repo);
    await ui.activate();
    assert.equal(ui.provider.getDiffPlan().baseBranch, 'origin/main');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['only-in-feature.txt']);
    repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    await ui.command('reviewActiveBranch');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['only-in-feature.txt']);
});

test('the selector defaults to the local tracking ref without changing the applied mode', async t => {
    const repo = repository(t);
    repo.trackMain({ symbolic: false });
    repo.git('remote', 'set-url', 'origin', './unavailable-remote');
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    const saved = await registry.createUncommittedReview('feature');
    const { GitService } = built('git/gitService');
    const { BranchSelectorWebviewProvider } = built('views/branchSelectorWebviewProvider');
    const git = new GitService(repo.root);
    t.after(() => git.dispose());
    assert.equal(await git.initialize(), true);
    const selector = new BranchSelectorWebviewProvider(ui.vscode.Uri.file(repo.root), git, registry);
    t.after(() => selector.dispose());
    ui.connectSelector(selector);
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.base, 'origin/main');
    assert.equal(repo.registry().preferredBaseBranch, 'origin/main');
    assert.equal(repo.registry().activeReviewId, saved.id);
});

test('quiet startup does not ask the remote for HEAD', async t => {
    const repo = repository(t);
    repo.trackMain({ symbolic: false });
    const ui = editor(t, repo);
    const git = built('git/gitService').GitService.prototype;
    const original = git.execGit;
    const remoteCalls = [];
    t.mock.method(git, 'execGit', async function (args, ...rest) {
        if (args[0] === 'ls-remote') {
            remoteCalls.push(args);
            throw new Error('unexpected network call');
        }
        return original.call(this, args, ...rest);
    });
    await ui.activate();
    assert.deepEqual(remoteCalls, []);
});

test('a state request during a Git outage does not describe the old checkout as current', {
    todo: 'limitation: the selector reports stale state during a Git outage',
}, async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.currentBranch, 'feature');
    const git = built('git/gitService').GitService.prototype;
    t.mock.method(git, 'getBranches', async () => { throw new Error('Git unavailable'); });
    repo.git('switch', 'main');
    await ui.message({ type: 'requestState' });
    assert.notEqual(ui.state.currentBranch, 'feature');
});
