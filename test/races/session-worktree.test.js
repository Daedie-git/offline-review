'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { gate, observe } = require('../helpers/raceFixtures');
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
        timeout: 1900,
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
        const retry = observe(t, 'session/requestScheduler', 'Ownership', 'delay')();
        const switching = fixture.session.selectWorktree('/linked');
        await thirdBranchScan.entered;
        thirdBranchScan.release();
        await retry;
        const clicked = saved ? fixture.session.activateReviewFromUi(linkedWorktree) : fixture.session.reviewUncommitted();
        await worktreeScan.entered;
        assert.equal(await switching, 'superseded');
        worktreeScan.release();
        assert.equal(await clicked, 'applied');
        assert.equal(fixture.active.id, linkedWorktree.id);
        assert.equal(branchScans, 3);
        assert.equal(fixture.plan.worktreeRoot, '/linked');
    });
}

for (const scenario of ['fails', 'succeeds', 'followed by another save', 'pending on dispose']) {
    const names = {
        fails: 'a source save invalidates a failed worktree scan so the selection retries',
        succeeds: 'a worktree switch does not publish a scan made stale by a source save',
        'followed by another save': 'a worktree switch incorporates two source saves without losing ownership',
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
                if (scan === 1) {
                    await selectScan.wait();
                    if (scenario === 'fails') throw new Error('scan invalidated by the save');
                }
                if (scan === 2) await saveScan.wait();
                if (scan === 3 && anotherSave) await laterSaveScan.wait();
                if (scan > (scenario === 'succeeds' ? 2 : 3)) throw new Error('redundant scan');
                return preparePlan(review);
            },
        });
        const switching = fixture.session.selectWorktree('/linked');
        await selectScan.entered;
        const save = () => fixture.session.handleDocumentSaved({ uri: { scheme: 'file', fsPath: '/linked/file.txt' } });
        save();
        selectScan.release();
        await saveScan.entered;
        assert.equal(fixture.plan.worktreeRoot, '/local');
        const disposed = scenario === 'pending on dispose';
        if (disposed) {
            fixture.session.dispose();
            assert.equal(await switching, 'superseded');
        }
        if (anotherSave) save();
        saveScan.release();
        if (anotherSave) {
            await laterSaveScan.entered;
            assert.equal(fixture.plan.worktreeRoot, '/local');
            laterSaveScan.release();
        }
        assert.equal(await switching, disposed ? 'superseded' : 'applied');
        assert.equal(scans, anotherSave ? 3 : 2);
        assert.equal(fixture.closes, 0);
        assert.equal(fixture.active.id, disposed ? firstWorktree.id : linkedWorktree.id);
        assert.equal(fixture.plan.worktreeRoot, disposed ? '/local' : '/linked');
    });
}