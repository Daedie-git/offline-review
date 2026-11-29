'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { built, gate } = require('../helpers/raceFixtures');

const { RequestScheduler } = built('session/requestScheduler');

test('an explicit request preempts a running refresh and only the latest input is retried', async t => {
    const scheduler = new RequestScheduler();
    t.after(() => scheduler.dispose());
    const heldRefresh = gate();
    const heldRequest = gate();
    const published = [];
    const first = scheduler.enqueue('comments:a', async work => {
        await heldRefresh.wait();
        if (work.current) published.push('stale');
        return 'applied';
    });
    await heldRefresh.entered;
    const request = scheduler.run(undefined, async work => {
        await heldRequest.wait();
        if (work.current) published.push('request');
        return 'applied';
    });
    await heldRequest.entered;
    assert.equal(await first, 'superseded');
    const old = scheduler.enqueue('comments:a', async () => { published.push('intermediate'); return 'applied'; });
    const latest = scheduler.enqueue('comments:a', async () => { published.push('latest'); return 'applied'; });
    assert.equal(await old, 'superseded');
    heldRefresh.release();
    assert.deepEqual(published, []);
    heldRequest.release();
    assert.equal(await request, 'applied');
    assert.equal(await latest, 'applied');
    assert.deepEqual(published, ['request', 'latest']);
});

test('revocation settles a superseded request even if its I/O never returns', async t => {
    const scheduler = new RequestScheduler();
    t.after(() => scheduler.dispose());
    const io = gate();
    const older = scheduler.run(undefined, async () => { await io.wait(); return 'applied'; });
    await io.entered;
    const newer = scheduler.run(undefined, async () => 'applied');
    assert.equal(await older, 'superseded');
    assert.equal(await newer, 'applied');
    // Intentionally never release the first request's I/O.
});

test('disposal cancels the request and queued work without starting a refresh', async () => {
    const scheduler = new RequestScheduler();
    const io = gate();
    const active = scheduler.run(undefined, async () => { await io.wait(); return 'applied'; });
    await io.entered;
    const queued = scheduler.enqueue('refs', async () => assert.fail('disposed refresh started'));
    scheduler.dispose();
    assert.equal(await active, 'superseded');
    assert.equal(await queued, 'superseded');
    assert.equal(await scheduler.run(undefined, async () => assert.fail('disposed request started')), 'superseded');
});
