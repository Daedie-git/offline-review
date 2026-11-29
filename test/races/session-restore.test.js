'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

const observeLate = t => observe(t, 'session/reviewSession', 'ReviewSession', 'restoreLate');

test('Refresh restores a saved target after its first comparison read fails', async t => {
    const repo = repository(t);
    const saved = await seedRegistry(t, repo).review();
    repo.git('switch', '-c', 'other', 'main');
    const ui = editor(t, repo);
    const git = built('git/gitService').GitService.prototype;
    const original = git.getChangedFiles;
    let failed = false;
    t.mock.method(git, 'getChangedFiles', async function (...args) {
        if (!failed) { failed = true; throw new Error('transient Git read failure'); }
        return original.apply(this, args);
    });
    await ui.activate();
    assert.equal(ui.provider.getDiffPlan(), undefined);
    assert.equal(repo.registry().activeReviewId, saved.id);
    await ui.command('refreshFiles');
    assert.equal(ui.provider.getDiffPlan().targetBranch, 'feature');
    assert.deepEqual(ui.provider.getAllFilePaths(), ['feature.txt']);
});

for (const failures of [1, 2]) {
    test(`activation registers Refresh after ${failures} failed Git branch lookup${failures === 1 ? '' : 's'}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        const git = built('git/gitService').GitService.prototype;
        const original = git.getCurrentBranch;
        let lookups = 0;
        t.mock.method(git, 'getCurrentBranch', async function (...args) {
            if (++lookups <= failures) throw new Error('Git temporarily unavailable');
            return original.apply(this, args);
        });
        await ui.activate();
        assert.ok(lookups >= failures);
        await ui.command('reviewActiveBranch');
        await ui.command('refreshFiles');
        assert.equal(ui.provider.getDiffPlan().targetBranch, 'feature');
    });
}

for (const scenario of ['alone', 'clear before discovery', 'preserve clear', 'switch during restore', 'obsolete lookup', 'switch before discovery', 'cancel dialog']) {
    const titles = {
        alone: 'late Git discovery restores a saved review with no user interaction',
        'clear before discovery': 'late Git discovery does not recreate a cleared review',
        'preserve clear': 'late Git discovery keeps the comparison retained by Clear',
        'switch during restore': 'a mode click while late restore is preparing keeps its result',
        'obsolete lookup': 'a failing late-restore lookup does not clear a newer mode selection',
        'switch before discovery': 'late Git discovery waits for the already pending mode switch',
        'cancel dialog': 'late Git discovery still restores after a saved-review dialog is cancelled',
    };
    test(titles[scenario], { timeout: 1900 }, async t => {
        const repo = repository(t);
        const ui = editor(t, repo, { late: true });
        repo.write('draft.txt', 'draft\n');
        const { registry, review } = seedRegistry(t, repo);
        const saved = ['clear before discovery', 'preserve clear', 'obsolete lookup'].includes(scenario) ? undefined : await review();
        const other = scenario === 'cancel dialog' ? await registry.createUncommittedReview('main', false) : undefined;
        const late = observeLate(t);
        await ui.activate();
        const discovering = late();
        const wait = gate();
        let clicked;
        let retained;
        if (scenario === 'clear before discovery' || scenario === 'preserve clear') {
            await ui.command('reviewUncommitted');
            ui.vscode.window.showWarningMessage = async () => 'Clear';
            await ui.command('clearActiveReview');
            assert.deepEqual(repo.registry().reviews, []);
            retained = ui.provider.getDiffPlan();
        } else if (scenario === 'cancel dialog') {
            ui.vscode.window.showWarningMessage = async () => { await wait.wait(); return 'Cancel'; };
            clicked = ui.command('activateReview', other.id);
            await wait.entered;
        } else if (scenario !== 'alone') {
            const git = built('git/gitService').GitService.prototype;
            const method = scenario === 'obsolete lookup' ? 'getCurrentBranch' : 'getChangedFiles';
            const original = git[method];
            let blocked = false;
            t.mock.method(git, method, async function (...args) {
                const matches = method === 'getCurrentBranch' || args[0].kind === (scenario === 'switch before discovery' ? 'worktree' : 'branch');
                if (!blocked && matches) {
                    blocked = true;
                    await wait.wait();
                    if (scenario === 'obsolete lookup') throw new Error('superseded lookup failed');
                }
                return original.apply(this, args);
            });
            if (scenario === 'switch before discovery') {
                clicked = ui.command('reviewUncommitted');
                await wait.entered;
            }
        }
        ui.discoverGit();
        const firstRestore = await discovering;
        if (scenario === 'switch during restore' || scenario === 'obsolete lookup') {
            await wait.entered;
            await ui.command('reviewUncommitted');
        }
        const deferredRestore = late();
        wait.release();
        await clicked;
        await firstRestore.result;
        if (scenario === 'cancel dialog') await (await deferredRestore).result;
        const plan = ui.provider.getDiffPlan();
        if (scenario === 'alone' || scenario === 'cancel dialog') {
            assert.equal(plan.reviewId, saved.id);
            assert.deepEqual(ui.provider.getAllFilePaths(), ['feature.txt']);
        } else if (scenario === 'clear before discovery' || scenario === 'preserve clear') {
            assert.deepEqual(repo.registry().reviews, []);
            assert.equal(repo.registry().activeReviewId, undefined);
            assert.equal(plan, retained);
        } else {
            assert.equal(plan.kind, 'worktree');
            assert.equal(repo.registry().activeReviewId, plan.reviewId);
        }
    });
}
