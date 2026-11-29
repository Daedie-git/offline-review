'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { built, editor, gate, observe, repository, seedRegistry } = require('../helpers/raceFixtures');

for (const secondCheckout of [false, true]) {
    test(`first use follows ${secondCheckout ? 'successive checkouts' : 'a checkout'} during restore`, async t => {
        const repo = repository(t);
        repo.trackMain();
        repo.git('branch', 'other', 'main');
        repo.git('branch', 'third', 'main');
        const ui = editor(t, repo);
        const first = gate();
        const second = gate();
        const resolver = built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
        const original = resolver.prepare;
        t.mock.method(resolver, 'prepare', async function (plan, ...args) {
            if (plan.targetBranch === 'feature') await first.wait();
            if (plan.targetBranch === 'other' && secondCheckout) await second.wait();
            return original.call(this, plan, ...args);
        });
        const open = observe(t, 'session/reviewSession', 'ReviewSession', 'openMode');
        const activating = ui.activate();
        await first.entered;
        repo.git('switch', 'other');
        repo.commit('other.txt');
        let reopened = open();
        ui.notifyGit();
        if (secondCheckout) {
            await second.entered;
            first.release();
            await activating;
            repo.git('switch', 'third');
            repo.commit('third.txt');
            reopened = open();
            ui.notifyGit();
            second.release();
        } else {
            first.release();
        }
        await activating;
        await (await reopened).result;
        const expected = secondCheckout ? 'third' : 'other';
        assert.equal(ui.provider.getDiffPlan().targetBranch, expected);
        assert.deepEqual(ui.provider.getAllFilePaths(), [`${expected}.txt`]);
    });
}

for (const scenario of ['clear', 'explicit', 'retry']) {
    test(`late first use handles a checkout during ${scenario === 'clear' ? 'Clear All' : scenario === 'explicit' ? 'an explicit open' : 'a pending retry'}`, async t => {
        const repo = repository(t);
        repo.trackMain();
        repo.git('branch', 'other', 'main');
        const ui = editor(t, repo, { late: true });
        const preparing = gate();
        const explicitPreparation = gate();
        const resolver = built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
        const original = resolver.prepare;
        let attempts = 0;
        t.mock.method(resolver, 'prepare', async function (plan, ...args) {
            if (plan.targetBranch !== 'feature') return original.call(this, plan, ...args);
            const attempt = ++attempts;
            if (scenario === 'retry' && attempt <= 3) {
                const file = `.vscode/offline-reviews/reviews/${plan.reviewId}/comments.json`;
                repo.write(file, JSON.stringify({
                    version: 2, sourceBranch: 'origin/main', targetBranch: 'feature',
                    sourceCommit: repo.main, targetCommit: repo.feature, threads: [],
                }) + ' '.repeat(attempt));
                ui.notifyComments(path.join(repo.root, file));
            } else if (attempt === 1) {
                await preparing.wait();
            } else if (scenario === 'explicit' && attempt === 2) {
                await explicitPreparation.wait();
            }
            return original.call(this, plan, ...args);
        });
        const restore = observe(t, 'session/reviewSession', 'ReviewSession', 'restoreLate');
        const open = observe(t, 'session/reviewSession', 'ReviewSession', 'openMode');
        const awaitRetry = observe(t, 'session/requestScheduler', 'Ownership', 'delay');
        await ui.activate();
        const restoring = restore();
        const retryPending = awaitRetry();
        ui.discoverGit();
        let clicked;
        if (scenario === 'explicit') {
            await preparing.entered;
            clicked = ui.command('reviewActiveBranch');
            await explicitPreparation.entered;
            preparing.release();
            await (await restoring).result;
        } else if (scenario === 'retry') {
            await retryPending;
        } else {
            await preparing.entered;
            ui.vscode.window.showWarningMessage = async () => 'Clear all';
            await ui.command('clearAllReviews');
            assert.deepEqual(repo.registry().reviews, []);
        }
        repo.git('switch', 'other');
        repo.commit('other.txt');
        const reopened = open();
        ui.notifyGit();
        preparing.release();
        explicitPreparation.release();
        await clicked;
        await (await restoring).result;
        if (scenario === 'clear') {
            assert.deepEqual(repo.registry().reviews, []);
        } else {
            await (await reopened).result;
            assert.equal(ui.provider.getDiffPlan().targetBranch, 'other');
            assert.deepEqual(ui.provider.getAllFilePaths(), ['other.txt']);
        }
    });
}

for (const duringLookup of [false, true]) {
    test(`Delete ${duringLookup ? 'in another window invalidates an open during branch lookup' : 'cancels an open already preparing its review'}`, async t => {
        const repo = repository(t);
        repo.trackMain();
        const ui = editor(t, repo);
        const seeded = seedRegistry(t, repo, { base: 'origin/main', active: false, seen: true });
        const saved = duringLookup ? await seeded.review() : undefined;
        await ui.activate();
        const blocked = gate();
        const prototype = duringLookup ? built('git/gitService').GitService.prototype
            : built('comments/reviewAnchorResolver').ReviewAnchorResolver.prototype;
        const method = duringLookup ? 'getCurrentBranch' : 'prepare';
        const original = prototype[method];
        let first = true;
        t.mock.method(prototype, method, async function (...args) {
            if (first) { first = false; await blocked.wait(); }
            return original.apply(this, args);
        });
        const opening = ui.command('reviewActiveBranch');
        await blocked.entered;
        if (duringLookup) {
            seedRegistry(t, repo).registry.deleteReview(saved.id);
        } else {
            ui.vscode.window.showWarningMessage = async () => 'Delete';
            await ui.command('deleteReview', repo.registry().reviews[0].id);
        }
        assert.deepEqual(repo.registry().reviews, []);
        if (!duringLookup) {
            for (const branch of ['main', 'feature']) {
                repo.git('switch', branch);
                ui.notifyGit();
            }
        }
        blocked.release();
        assert.equal(await opening, 'superseded');
        assert.deepEqual(repo.registry().reviews, []);
        assert.equal(ui.provider.getDiffPlan(), undefined);
        if (duringLookup) {
            // A new request sees the identity as absent from the start and is allowed to open it.
            assert.equal(await ui.command('reviewActiveBranch'), 'applied');
            assert.notEqual(ui.provider.getDiffPlan().reviewId, saved.id);
            // With no registry history, a pair created and deleted entirely between
            // the two reads is indistinguishable from a pair that never existed.
        }
    });
}
