'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { gate } = require('../helpers/raceFixtures');
const { raceSession } = require('../helpers/raceSession');

const firstBranch = { id: 'a', mode: 'branch', baseBranch: 'main', targetBranch: 'local' };
const linkedBranch = { ...firstBranch, id: 'b', targetBranch: 'linked' };
const firstWorktree = { id: 'local', mode: 'uncommitted', branch: 'local' };
const linkedWorktree = { id: 'linked', mode: 'uncommitted', branch: 'linked' };
const preparePlan = (review, worktreeRoot = '/linked') => ({
    plan: { kind: review.mode === 'branch' ? 'branch' : 'worktree', reviewId: review.id, worktreeRoot },
    files: [],
});

for (const saved of [false, true]) {
    test(`a ${saved ? 'saved-review activation' : 'mode click'} wins over a worktree retry`, {
        timeout: 1900, todo: saved && 'limitation: saved-review activation does not count as explicit',
    }, async t => {
        const thirdBranchScan = gate();
        const worktreeScan = gate();
        let branchScans = 0;
        const fixture = raceSession(t, {
            reviews: [firstBranch, linkedBranch, linkedWorktree], initial: firstBranch,
            initialPlan: preparePlan(firstBranch, '/local').plan,
            async prepare(review, invalidate) {
                if (review === linkedBranch && ++branchScans <= 3) {
                    invalidate();
                    if (branchScans === 3) await thirdBranchScan.wait();
                }
                if (review === linkedWorktree) await worktreeScan.wait();
                return preparePlan(review);
            },
        });
        const switching = fixture.session.handleWorktreeSelectionChanged();
        await thirdBranchScan.entered;
        thirdBranchScan.release();
        await nextTurn(); // Drain the third attempt and arm the real retry timer.
        const clicked = saved ? fixture.session.activateReviewFromUi(linkedWorktree) : fixture.session.reviewUncommitted();
        await worktreeScan.entered;
        await switching; // The 100 ms retry settles while the click is still preparing.
        worktreeScan.release();
        await clicked;
        assert.equal(fixture.active.id, linkedWorktree.id);
        assert.equal(branchScans, 3);
        assert.equal(fixture.plan.worktreeRoot, '/linked');
    });
}

for (const scenario of ['fails', 'succeeds', 'followed by another save', 'pending on dispose']) {
    const names = {
        fails: 'a worktree switch retries after the source save fails',
        succeeds: 'a worktree switch does not rescan after a successful source save',
        'followed by another save': 'a worktree switch waits through two successive source saves',
        'pending on dispose': 'a worktree switch does not publish or rescan after disposal',
    };
    test(names[scenario], { timeout: 1900 }, async t => {
        const selectScan = gate();
        const saveScan = gate();
        const laterSaveScan = gate();
        const anotherSave = scenario === 'followed by another save';
        let scans = 0;
        const fixture = raceSession(t, {
            reviews: [firstWorktree, linkedWorktree], initial: firstWorktree,
            initialPlan: preparePlan(firstWorktree, '/local').plan,
            async prepare(review) {
                const scan = ++scans;
                if (scan === 1) await selectScan.wait();
                if (scan === 2) {
                    await saveScan.wait();
                    if (scenario === 'fails') throw new Error('transient failure on save');
                }
                if (scan === 3 && anotherSave) await laterSaveScan.wait();
                if (scan > (scenario === 'succeeds' ? 2 : 3)) throw new Error('redundant scan');
                return preparePlan(review);
            },
        });
        const switching = fixture.session.handleWorktreeSelectionChanged();
        await selectScan.entered;
        const save = () => fixture.session.handleDocumentSaved({ uri: { scheme: 'file', fsPath: '/linked/file.txt' } });
        save();
        await saveScan.entered;
        selectScan.release();
        await nextTurn();
        if (anotherSave) {
            save();
            await laterSaveScan.entered;
            saveScan.release();
            await nextTurn();
            laterSaveScan.release();
        } else {
            if (scenario === 'pending on dispose') fixture.session.dispose();
            saveScan.release();
        }
        await switching;
        const disposed = scenario === 'pending on dispose';
        assert.equal(scans, scenario === 'fails' || anotherSave ? 3 : 2);
        assert.equal(fixture.closes, 0);
        assert.equal(fixture.active.id, disposed ? firstWorktree.id : linkedWorktree.id);
        assert.equal(fixture.plan.worktreeRoot, disposed ? '/local' : '/linked');
    });
}