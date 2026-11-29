'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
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
    test(`a failing base pick preserves ${sameBase ? 'another window’s choice of the same base' : 'a different base chosen by another window'}`, async t => {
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
        const preparingBase = repo.registry().preferredBaseBranch;
        const other = seedRegistry(t, repo).registry;
        const winningBase = sameBase ? 'next' : 'origin/main';
        await other.createBranchReview(winningBase, 'other');
        blocked.release();
        await pending;
        const disk = repo.registry();
        assert.equal(ui.state.base, 'main');
        assert.equal(disk.reviews.find(review => review.id === disk.activeReviewId).targetBranch, 'other');
        assert.equal(disk.preferredBaseBranch, winningBase);
        assert.equal(preparingBase, 'main', 'no preference is written during preparation');
    });
}

for (const targetDeleted of [false, true]) {
    test(`a base pick keeps the saved target ${targetDeleted ? 'using its fallback SHA after deletion' : 'when another branch is checked out'}`, async t => {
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
    test(`an unrelated base is not selected${switchModes ? ' and does not reappear after switching modes' : ''}`, async t => {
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
    assert.equal(repo.registry().preferredBaseBranch, undefined);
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

test('a state request during a Git outage does not describe the old checkout as current', async t => {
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
    assert.equal(ui.state.currentBranch, 'main');
    assert.equal(ui.state.gitUnavailable, true);
    assert.deepEqual(ui.branches, ['feature', 'main'], 'a failed list retains its last good local branches');
});

for (const empty of [false, true]) {
    test(`the selector does not treat ${empty ? 'an empty branch list' : 'detached HEAD'} as a Git outage`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        repo.git('switch', '--detach');
        if (empty) repo.git('branch', '-D', 'main', 'feature');
        await ui.activate();
        await ui.message({ type: 'requestState' });
        assert.equal(ui.state.currentBranch, '');
        assert.equal(ui.state.gitUnavailable, false);
        assert.equal(ui.state.remotesUnavailable, false);
        assert.deepEqual(ui.branches, empty ? [] : ['feature', 'main']);
    });
}

function renderSelector() {
    const nodes = new Map();
    const messages = [];
    let receive;
    const node = () => ({
        hidden: true, textContent: '', value: '', dataset: {},
        classList: { add() {}, toggle() {}, contains() { return false; } },
        replaceChildren(...children) { this.textContent = ''; this.append(...children); },
        append(...children) { this.textContent += children.map(child => child.textContent).join(''); },
    });
    runInNewContext(fs.readFileSync(require.resolve('../../media/branchSelector.js'), 'utf8'), {
        acquireVsCodeApi: () => ({ postMessage: message => messages.push(message) }),
        window: { addEventListener: (_event, handler) => { receive = handler; } },
        document: {
            getElementById(id) {
                if (!nodes.has(id)) nodes.set(id, node());
                return nodes.get(id);
            },
            createTextNode: textContent => ({ textContent }), createElement: node,
        },
    });
    return {
        messages, retry: nodes.get('retryGit'), status: nodes.get('status'),
        input: nodes.get('baseInput'), render: data => receive({ data }),
    };
}

for (const manual of [true, false]) {
    test(`the selector recovers ${manual ? 'when Retry is clicked' : 'on the next repository notice'}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await ui.activate();
        const git = built('git/gitService').GitService.prototype;
        const branch = git.getCurrentBranch;
        let unavailable = true;
        t.mock.method(git, 'getCurrentBranch', function () {
            if (unavailable) return Promise.reject(new Error('symbolic-ref failed'));
            return branch.call(this);
        });
        await ui.message({ type: 'requestState' });
        const sidebar = renderSelector();
        sidebar.render(ui.state);
        assert.equal(ui.state.currentBranch, '');
        assert.equal(sidebar.status.textContent, 'Git unavailable');
        assert.equal(sidebar.retry.hidden, false);
        unavailable = false;
        if (manual) {
            sidebar.retry.onclick();
            assert.equal(sidebar.messages.at(-1).type, 'requestState');
            await ui.message(sidebar.messages.at(-1));
        } else {
            const refresh = observe(t, 'views/branchSelectorWebviewProvider', 'BranchSelectorWebviewProvider', 'pushFullState')();
            ui.notifyGit();
            await (await refresh).result;
        }
        sidebar.render(ui.state);
        assert.equal(ui.state.currentBranch, 'feature');
        assert.equal(ui.state.gitUnavailable, false);
        assert.equal(sidebar.retry.hidden, true);
    });
}

test('Active branch resolves the advertised primary instead of persisting the offline guess', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const remote = path.join(repo.root, '.git', 'origin.git');
    repo.git('init', '--bare', remote);
    repo.git('remote', 'add', 'origin', remote);
    repo.git('push', 'origin', 'feature:refs/heads/release');
    repo.git(`--git-dir=${remote}`, 'symbolic-ref', 'HEAD', 'refs/heads/release');
    repo.commit('next.txt');
    await seedRegistry(t, repo).registry.createUncommittedReview('feature');
    await ui.activate();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.base, 'main');
    assert.equal(await ui.command('reviewActiveBranch'), 'applied');
    assert.equal(ui.provider.getDiffPlan().baseBranch, 'origin/release');
    assert.equal(repo.registry().preferredBaseBranch, 'origin/release');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['next.txt']);
});

for (const interruptedBy of ['another notice', 'a newer mode']) {
    test(interruptedBy === 'another notice' ? 'a notice during a failing retry starts a follow-up'
        : 'a newer mode does not cancel in-flight selector recovery', async t => {
        const ui = editor(t, repository(t));
        const restored = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
        await ui.activate();
        const selector = (await restored).receiver.branchSelectorProvider;
        const git = built('git/gitService').GitService.prototype;
        const list = git.getBranches;
        let down = true;
        let block = false;
        const pending = gate();
        t.mock.method(git, 'getBranches', async function (...args) {
            const unavailable = down;
            if (block) { block = false; await pending.wait(); }
            if (unavailable) throw new Error('Git unavailable');
            return list.apply(this, args);
        });
        await ui.message({ type: 'requestState' });
        assert.equal(ui.state.gitUnavailable, true);
        const retries = t.mock.method(selector, 'pushFullState');
        if (interruptedBy === 'a newer mode') down = false;
        block = true;
        ui.notifyGit();
        await pending.entered;
        down = false;
        if (interruptedBy === 'another notice') ui.notifyGit();
        else selector.setMode('uncommitted');
        pending.release();
        await retries.mock.calls[0].result;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(retries.mock.callCount(), interruptedBy === 'another notice' ? 2 : 1);
        if (interruptedBy === 'another notice') await retries.mock.calls[1].result;
        else assert.equal(ui.state.mode, 'uncommitted');
        assert.equal(ui.state.gitUnavailable, false);
        assert.deepEqual(ui.branches, ['feature', 'main']);
    });
}

test('a successful review open requests selector recovery without a Git notice', async t => {
    const ui = editor(t, repository(t));
    const restored = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restored).receiver.branchSelectorProvider;
    const git = built('git/gitService').GitService.prototype;
    const branch = git.getCurrentBranch;
    let down = true;
    t.mock.method(git, 'getCurrentBranch', async function () {
        if (down) throw new Error('symbolic-ref failed');
        return branch.call(this);
    });
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.gitUnavailable, true);
    const requests = t.mock.method(selector, 'pushFullState');
    down = false;
    assert.equal(await ui.command('reviewUncommitted'), 'applied');
    assert.equal(requests.mock.callCount(), 1);
    await requests.mock.calls[0].result;
    assert.equal(ui.state.gitUnavailable, false);
    assert.equal(ui.state.currentBranch, 'feature');
});

test('an older failed dropdown request cannot erase a newer branch list', async t => {
    const ui = editor(t, repository(t));
    await ui.activate();
    await ui.message({ type: 'requestState' });
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    let first = true;
    const pending = gate();
    t.mock.method(git, 'getBranches', async function (...args) {
        if (first) { first = false; await pending.wait(); throw new Error('stale outage'); }
        return list.apply(this, args);
    });
    const before = ui.message({ type: 'refreshBranches' });
    await pending.entered;
    await ui.message({ type: 'refreshBranches' });
    pending.release();
    await before;
    assert.deepEqual(ui.branches, ['feature', 'main']);
    assert.equal(ui.state.gitUnavailable, false);
    assert.ok(!ui.notices.some(message => message.includes('stale outage')));
});

test('a dropdown refresh does not replace the active base search', async t => {
    const ui = editor(t, repository(t));
    await ui.activate();
    await ui.message({ type: 'requestState' });
    const sidebar = renderSelector();
    sidebar.render(ui.state);
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    const pending = gate();
    t.mock.method(git, 'getBranches', async function (...args) {
        await pending.wait();
        return list.apply(this, args);
    });
    sidebar.input.onfocus();
    const refreshing = ui.message(sidebar.messages.at(-1));
    await pending.entered;
    sidebar.input.value = 'fea';
    sidebar.input.oninput();
    pending.release();
    await refreshing;
    sidebar.render(ui.state);
    assert.equal(sidebar.input.value, 'fea');
});

test('late repository discovery refreshes the unavailable selector before restore finishes', async t => {
    const repo = repository(t);
    const ui = editor(t, repo, { late: true });
    await seedRegistry(t, repo).review();
    await ui.activate();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.gitUnavailable, true);
    const session = built('session/reviewSession').ReviewSession.prototype;
    const restore = session.restoreLate;
    const pending = gate();
    const restoreCalls = t.mock.method(session, 'restoreLate', async function (...args) {
        await pending.wait();
        return restore.apply(this, args);
    });
    const selector = built('views/branchSelectorWebviewProvider').BranchSelectorWebviewProvider.prototype;
    const refreshes = t.mock.method(selector, 'pushFullState');
    ui.discoverGit();
    await pending.entered;
    try {
        assert.equal(refreshes.mock.callCount(), 1);
        await refreshes.mock.calls[0].result;
        assert.equal(ui.state.gitUnavailable, false);
        assert.deepEqual(ui.branches, ['feature', 'main']);
    } finally {
        pending.release();
    }
    await restoreCalls.mock.calls[0].result;
    assert.equal(ui.provider.getDiffPlan().targetBranch, 'feature');
});

test('review publication recovers a dropdown failure that completes after the review opens', async t => {
    const ui = editor(t, repository(t));
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    await ui.message({ type: 'requestState' });
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    const pending = gate();
    let first = true;
    t.mock.method(git, 'getBranches', async function (...args) {
        if (first) { first = false; await pending.wait(); throw new Error('old list failure'); }
        return list.apply(this, args);
    });
    const dropdown = ui.message({ type: 'refreshBranches' });
    await pending.entered;
    try {
        assert.equal(await ui.command('reviewActiveBranch'), 'applied');
        assert.equal(ui.state.gitUnavailable, false);
    } finally {
        pending.release();
    }
    await dropdown;
    if (ui.state.gitUnavailable) await selector.fullRead;
    assert.equal(ui.state.gitUnavailable, false);
    assert.deepEqual(ui.branches, ['feature', 'main']);
});

function measureSelectorReads(t, selector) {
    const full = selector.pushFullState;
    let active = 0;
    let peak = 0;
    const reads = t.mock.method(selector, 'pushFullState', async function (...args) {
        peak = Math.max(peak, ++active);
        try { return await full.apply(this, args); } finally { active--; }
    });
    const git = ['getCurrentBranch', 'getBranches', 'listWorktrees'].map(method => t.mock.method(selector.gitService, method));
    return { reads, counts: () => ({ starts: reads.mock.callCount(), peak, git: git.map(method => method.mock.callCount()) }) };
}

async function startSelectorOutage(t) {
    const ui = editor(t, repository(t));
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    let down = true;
    const control = { reads: 0, read: async listNow => listNow() };
    t.mock.method(git, 'getBranches', async function (...args) {
        if (down) throw new Error('Git unavailable');
        control.reads++;
        return control.read(() => list.apply(this, args));
    });
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.gitUnavailable, true);
    down = false;
    return { ui, selector, control };
}

test('manual Retry joins the full-read queue and services the pending notice', async t => {
    const { ui, selector, control } = await startSelectorOutage(t);
    const automatic = gate();
    const manual = gate();
    const cost = measureSelectorReads(t, selector);
    control.read = async list => {
        if (control.reads === 1) { await automatic.wait(); throw new Error('old outage'); }
        if (control.reads === 2) await manual.wait();
        return list();
    };
    ui.notifyGit();
    await automatic.entered;
    ui.notifyGit();
    const retry = ui.message({ type: 'requestState' });
    try {
        assert.equal(cost.reads.mock.callCount(), 1);
    } finally {
        automatic.release();
    }
    await manual.entered;
    manual.release();
    await retry;
    assert.deepEqual(cost.counts(), { starts: 2, peak: 1, git: [2, 2, 4] });
    assert.equal(control.reads, 2);
    assert.equal(ui.state.gitUnavailable, false);
    assert.deepEqual(ui.branches, ['feature', 'main']);
});

test('steady status notices cause at most one follow-up after a healthy recovery read', async t => {
    const { ui, selector, control } = await startSelectorOutage(t);
    const pending = gate();
    const git = selector.gitService;
    const branch = git.getCurrentBranch;
    let first = true;
    t.mock.method(git, 'getCurrentBranch', async function (...args) {
        const value = await branch.apply(this, args);
        if (first) { first = false; await pending.wait(); }
        return value;
    });
    const cost = measureSelectorReads(t, selector);
    ui.notifyGit();
    await pending.entered;
    for (let index = 0; index < 8; index++) ui.notifyGit();
    pending.release();
    await cost.reads.mock.calls[0].result;
    await cost.reads.mock.calls[1].result;
    for (let index = 0; index < 8; index++) ui.notifyGit();
    assert.equal(control.reads, 2);
    assert.deepEqual(cost.counts(), { starts: 2, peak: 1, git: [2, 2, 4] });
    assert.equal(ui.state.gitUnavailable, false);
});

test('a dropdown focus during initial load still infers a base without replacing search text', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    seedRegistry(t, repo, { seen: true });
    await ui.activate();
    const git = built('git/gitService').GitService.prototype;
    const branch = git.getCurrentBranch;
    const pending = gate();
    let first = true;
    t.mock.method(git, 'getCurrentBranch', async function (...args) {
        if (first) { first = false; await pending.wait(); }
        return branch.apply(this, args);
    });
    const initial = ui.message({ type: 'requestState' });
    await pending.entered;
    const sidebar = renderSelector();
    sidebar.input.onfocus();
    sidebar.input.value = 'fea';
    sidebar.input.oninput();
    try {
        await ui.message(sidebar.messages.at(-1));
    } finally {
        pending.release();
    }
    await initial;
    sidebar.render(ui.state);
    assert.equal(ui.state.base, 'main');
    assert.deepEqual(ui.branches, ['feature', 'main']);
    assert.equal(sidebar.input.value, 'fea');
});

for (const [message, method] of [['refreshBranches', 'getBranches'], ['refreshWorktrees', 'listWorktrees']]) {
    test(`a successful ${message} read preserves the checkout recovery notice`, async t => {
        const ui = editor(t, repository(t));
        const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
        await ui.activate();
        const selector = (await restoring).receiver.branchSelectorProvider;
        const git = built('git/gitService').GitService.prototype;
        const branch = git.getCurrentBranch;
        let down = true;
        t.mock.method(git, 'getCurrentBranch', async function () {
            if (down) throw new Error('checkout unavailable');
            return branch.call(this);
        });
        await ui.message({ type: 'requestState' });
        assert.equal(ui.state.gitUnavailable, true);
        down = false;
        const reads = t.mock.method(selector, 'pushFullState');
        const pending = gate();
        const list = git[method];
        let first = true;
        t.mock.method(git, method, async function (...args) {
            if (first) { first = false; await pending.wait(); }
            return list.apply(this, args);
        });
        const dropdown = ui.message({ type: message });
        await pending.entered;
        ui.notifyGit();
        pending.release();
        await dropdown;
        assert.equal(reads.mock.callCount(), 1);
        await reads.mock.calls[0].result;
        assert.equal(ui.state.gitUnavailable, false);
        assert.equal(ui.state.currentBranch, 'feature');
    });
}

test('a branch list read does not block fallback from a removed worktree', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'feature');
    await seedRegistry(t, repo).review();
    const ui = editor(t, repo);
    await ui.activate();
    await ui.message({ type: 'selectWorktree', root: linked });
    await ui.message({ type: 'requestState' });
    assert.equal(ui.worktreeState.selectedRoot, linked);
    const git = built('git/gitService').GitService.prototype;
    const list = git.listWorktrees;
    const pending = gate();
    let first = true;
    t.mock.method(git, 'listWorktrees', async function (...args) {
        const result = await list.apply(this, args);
        if (first) { first = false; await pending.wait(); }
        return result;
    });
    repo.git('worktree', 'remove', '--force', linked);
    const worktrees = ui.message({ type: 'refreshWorktrees' });
    await pending.entered;
    await ui.message({ type: 'refreshBranches' });
    pending.release();
    await worktrees;
    assert.equal(ui.worktreeState.selectedRoot, repo.root);
    assert.ok(!ui.worktreeState.worktrees.some(worktree => worktree.root === linked));
});

test('a checkout notice during successful recovery verifies the newer linked HEAD', async t => {
    const repo = repository(t);
    const linked = path.join(repo.root, '.git', 'linked');
    repo.git('worktree', 'add', '-b', 'linked', linked, 'feature');
    repo.git('branch', 'later', repo.feature);
    await seedRegistry(t, repo).review();
    const ui = editor(t, repo);
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    await ui.message({ type: 'selectWorktree', root: linked });
    const git = built('git/gitService').GitService.prototype;
    const current = git.getCurrentBranch;
    let down = true;
    const pending = gate();
    let first = true;
    t.mock.method(git, 'getCurrentBranch', async function (...args) {
        if (down) throw new Error('checkout unavailable');
        const branch = await current.apply(this, args);
        if (first) { first = false; await pending.wait(); }
        return branch;
    });
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.gitUnavailable, true);
    down = false;
    const publications = [];
    const publish = selector.updateWebview;
    t.mock.method(selector, 'updateWebview', function (...args) {
        publish.apply(this, args);
        publications.push(ui.state);
    });
    const reads = t.mock.method(selector, 'pushFullState');
    ui.notifyGit();
    await pending.entered;
    repo.git('-C', linked, 'switch', 'later');
    ui.notifyGit();
    pending.release();
    await reads.mock.calls[0].result;
    assert.equal(reads.mock.callCount(), 2);
    await reads.mock.calls[1].result;
    assert.equal(ui.state.currentBranch, 'later');
    assert.equal(ui.state.gitUnavailable, false);
    assert.equal(ui.worktreeState.worktrees.find(worktree => worktree.root === linked).branch, 'later');
    assert.ok(!publications.some(state => !state.gitUnavailable && state.currentBranch !== 'later'));
});

test('review-state changes do not discard an in-flight branch list', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    await ui.message({ type: 'requestState' });
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    const pending = gate();
    t.mock.method(git, 'getBranches', async function (...args) {
        const result = await list.apply(this, args);
        await pending.wait();
        return result;
    });
    repo.git('branch', 'created-meanwhile');
    const dropdown = ui.message({ type: 'refreshBranches' });
    await pending.entered;
    selector.setMode('uncommitted');
    selector.setTargetBranch('feature');
    selector.setReviewState({ currentBranch: 'feature' });
    pending.release();
    await dropdown;
    assert.ok(ui.branches.includes('created-meanwhile'));
    assert.equal(ui.state.mode, 'uncommitted');
});

for (const part of ['local', 'remote', 'worktrees']) {
    test(`a ${part} focus failure exposes Retry and preserves the valid list data`, async t => {
        const repo = repository(t);
        repo.trackMain();
        const ui = editor(t, repo);
        const restore = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
        await ui.activate();
        await ui.message({ type: 'requestState' });
        const git = (await restore).receiver.gitService;
        if (part === 'worktrees') {
            const list = t.mock.method(git, 'listWorktrees', async () => { throw new Error('worktrees unavailable'); });
            const previous = ui.worktreeState.worktrees;
            await ui.message({ type: 'refreshWorktrees' });
            assert.deepEqual(ui.worktreeState.worktrees, previous);
            list.mock.restore();
        } else {
            const previous = ui.branches;
            const list = git.repo.getBranches;
            const mock = t.mock.method(git.repo, 'getBranches', async query => {
                if ((part === 'local') === !query.remote) throw new Error(`${part} unavailable`);
                return list(query);
            });
            await ui.message({ type: 'refreshBranches' });
            assert.deepEqual(ui.branches, part === 'remote' ? ['feature', 'main'] : previous);
            mock.mock.restore();
        }
        assert.equal(ui.state.gitUnavailable, part !== 'remote');
        assert.equal(ui.state.remotesUnavailable, part === 'remote');
        const sidebar = renderSelector();
        sidebar.render(ui.state);
        assert.equal(sidebar.retry.hidden, false);
    });
}

test('a notice during the first failing full read schedules its recovery', async t => {
    const ui = editor(t, repository(t));
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    const pending = gate();
    const git = selector.gitService;
    const branch = git.getCurrentBranch;
    let first = true;
    t.mock.method(git, 'getCurrentBranch', async function (...args) {
        if (first) { first = false; await pending.wait(); throw new Error('first failure'); }
        return branch.apply(this, args);
    });
    const cost = measureSelectorReads(t, selector);
    const reading = ui.message({ type: 'requestState' });
    await pending.entered;
    ui.notifyGit();
    pending.release();
    await reading;
    assert.equal(cost.reads.mock.callCount(), 2);
    await cost.reads.mock.calls[1].result;
    assert.deepEqual(cost.counts(), { starts: 2, peak: 1, git: [2, 2, 3] });
    assert.equal(ui.state.gitUnavailable, false);
});

test('notices during a failing follow-up demand exactly one more full read', async t => {
    const { ui, selector, control } = await startSelectorOutage(t);
    const pauses = [gate(), gate()];
    control.read = async list => {
        const pause = pauses[control.reads - 1];
        if (pause) { await pause.wait(); throw new Error('still unavailable'); }
        return list();
    };
    const cost = measureSelectorReads(t, selector);
    ui.notifyGit();
    for (const pause of pauses) {
        await pause.entered;
        for (let index = 0; index < 8; index++) ui.notifyGit();
        pause.release();
    }
    await cost.reads.mock.calls[1].result;
    assert.equal(cost.reads.mock.callCount(), 3);
    await cost.reads.mock.calls[2].result;
    assert.deepEqual(cost.counts(), { starts: 3, peak: 1, git: [3, 3, 6] });
    assert.equal(ui.state.gitUnavailable, false);
});

test('a newer successful branch list suppresses an older full read’s branch failure', async t => {
    const ui = editor(t, repository(t));
    await ui.activate();
    await ui.message({ type: 'requestState' });
    const git = built('git/gitService').GitService.prototype;
    const list = git.getBranches;
    const pending = gate();
    let first = true;
    t.mock.method(git, 'getBranches', async function (...args) {
        if (first) { first = false; await pending.wait(); throw new Error('older branch-list failure'); }
        return list.apply(this, args);
    });
    const full = ui.message({ type: 'requestState' });
    await pending.entered;
    await ui.message({ type: 'refreshBranches' });
    pending.release();
    await full;
    assert.equal(ui.state.gitUnavailable, false);
    assert.deepEqual(ui.branches, ['feature', 'main']);
});

test('a failed list does not blank or persist over the preferred base', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    const { registry } = seedRegistry(t, repo);
    registry.setPreferredBaseBranch('main');
    await registry.createUncommittedReview('feature');
    await ui.activate();
    await ui.message({ type: 'requestState' });
    assert.equal(ui.state.base, 'main');
    t.mock.method(built('git/gitService').GitService.prototype, 'getBranches', async () => { throw new Error('branch list failed'); });
    await ui.message({ type: 'refreshBranches' });
    assert.equal(ui.state.gitUnavailable, true);
    assert.equal(ui.state.base, 'main');
    assert.equal(repo.registry().preferredBaseBranch, 'main');
});

test('healthy idle notices make no selector Git calls', async t => {
    const ui = editor(t, repository(t));
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    await ui.message({ type: 'requestState' });
    const cost = measureSelectorReads(t, selector);
    for (let index = 0; index < 8; index++) ui.notifyGit();
    assert.deepEqual(cost.counts(), { starts: 0, peak: 0, git: [0, 0, 0] });
});

test('a finite burst spends one recovery read even when an older list finishes late', async t => {
    const { ui, selector, control } = await startSelectorOutage(t);
    const oldList = gate();
    const failing = gate();
    control.read = async list => {
        if (control.reads === 1) await oldList.wait();
        if (control.reads === 2) { await failing.wait(); throw new Error('full read failed'); }
        return list();
    };
    const partial = ui.message({ type: 'refreshBranches' });
    await oldList.entered;
    const cost = measureSelectorReads(t, selector);
    const full = ui.message({ type: 'requestState' });
    await failing.entered;
    for (let index = 0; index < 8; index++) ui.notifyGit();
    failing.release();
    await full;
    assert.equal(cost.reads.mock.callCount(), 2);
    await cost.reads.mock.calls[1].result;
    oldList.release();
    await partial;
    assert.deepEqual(cost.counts(), { starts: 2, peak: 1, git: [2, 2, 4] });
    assert.equal(ui.state.gitUnavailable, false);
});

test('an unavailable upstream lookup is distinguishable from no upstream', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.trackMain();
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const git = (await restoring).receiver.gitService;
    assert.equal(await git.getUpstreamBranch('main'), 'origin/main');
    assert.equal(await git.getUpstreamBranch('feature'), undefined);
    t.mock.method(git, 'execGit', async () => { throw new Error('Git unavailable'); });
    await assert.rejects(git.getUpstreamBranch('feature'), /Git unavailable/);
});

test('a remote query failure keeps local branches and marks remotes unavailable', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    repo.trackMain();
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const git = (await restoring).receiver.gitService;
    const list = git.repo.getBranches;
    let unavailable = false;
    t.mock.method(git.repo, 'getBranches', async query => {
        if (unavailable && query.remote) throw new Error('remote tracking refs unavailable');
        return list(query);
    });
    await ui.message({ type: 'requestState' });
    assert.ok(ui.branches.includes('origin/main'));
    unavailable = true;
    const { RemoteBranchesUnavailableError } = built('git/gitService');
    await assert.rejects(git.getBranches(true), RemoteBranchesUnavailableError);
    const partial = await git.getBranches(true, { outcomes: true });
    assert.deepEqual(partial.local, { status: 'success', value: ['feature', 'main'] });
    assert.equal(partial.remote.status, 'failed');
    assert.deepEqual((await git.getBranches(false, { outcomes: true })).remote, { status: 'not-attempted' });
    await ui.message({ type: 'requestState' });
    const sidebar = renderSelector();
    sidebar.render(ui.state);
    assert.equal(ui.state.gitUnavailable, false);
    assert.equal(ui.state.remotesUnavailable, true);
    assert.deepEqual(ui.branches, ['feature', 'main']);
    assert.match(sidebar.status.textContent, /Remote branches unavailable/);
    assert.equal(sidebar.retry.hidden, false);
});

test('a notice during a healthy selector load never posts Git unavailable', async t => {
    const ui = editor(t, repository(t));
    const restoring = observe(t, 'session/reviewSession', 'ReviewSession', 'restore')();
    await ui.activate();
    const selector = (await restoring).receiver.branchSelectorProvider;
    const posted = [];
    const post = selector.view.webview.postMessage.bind(selector.view.webview);
    selector.view.webview.postMessage = async message => {
        if (message.type === 'setState') posted.push(message.gitUnavailable);
        return post(message);
    };
    const load = ui.message({ type: 'requestState' });
    ui.notifyGit(); // an ordinary status refresh while the view loads
    await load;
    while (selector.fullRead) await selector.fullRead;
    assert.ok(posted.length > 0);
    assert.equal(posted.includes(true), false, 'a healthy re-check keeps showing the last value');
});
