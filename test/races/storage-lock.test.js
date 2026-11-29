'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { built, repository, seedRegistry } = require('../helpers/raceFixtures');

test('deletion and a comment write cannot leave an orphan review bucket', {
    todo: 'limitation: deleting after the membership check leaves an orphan comments file',
}, async t => {
    const repo = repository(t);
    const { registry, review } = seedRegistry(t, repo);
    const saved = await review();
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const other = seedRegistry(t, repo).registry;
    const commentsPath = registry.getCommentsFilePath(saved);
    const reviewDir = path.dirname(commentsPath);
    const mkdir = fs.mkdirSync;
    let interleaved = false;
    let retryDelete = false;
    t.mock.method(fs, 'mkdirSync', function (target, ...args) {
        if (target === reviewDir && !interleaved) {
            interleaved = true;
            try {
                other.deleteReview(saved.id);
            } catch (error) {
                assert.match(error.message, /busy/);
                retryDelete = true;
            }
        }
        return mkdir.call(this, target, ...args);
    });
    try {
        storage.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
            'feature.txt', 0, 0, 'concurrent comment', 'Reviewer');
    } catch (error) {
        assert.match(error.message, /no longer exists/);
    }
    if (retryDelete) other.deleteReview(saved.id);
    assert.equal(interleaved, true);
    assert.deepEqual(repo.registry().reviews, []);
    assert.equal(fs.existsSync(commentsPath), false);
});

test('a stale lock is not reclaimed from a PID invisible in the contender’s namespace', {
    todo: 'limitation: PID-namespace-local liveness can incorrectly reclaim a storage lock',
}, async t => {
    const repo = repository(t);
    const { registry, review } = seedRegistry(t, repo);
    await review();
    const lock = path.join(path.dirname(repo.registryPath), '.registry.lock');
    const owner = { pid: 12345, createdAt: Date.now() - 120_000, token: randomUUID() };
    fs.writeFileSync(lock, JSON.stringify(owner));
    const kill = process.kill;
    t.mock.method(process, 'kill', function (pid, signal) {
        if (pid === owner.pid && signal === 0) {
            throw Object.assign(new Error('PID not present in this namespace'), { code: 'ESRCH' });
        }
        return kill.call(this, pid, signal);
    });
    assert.throws(() => registry.setPreferredBaseBranch('next'), /busy|owner/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), owner);
    assert.equal(repo.registry().preferredBaseBranch, 'main');
});

test('a lock holder records identity that distinguishes unrelated PID 1 processes', {
    skip: process.platform !== 'linux',
    todo: 'limitation: lock records cannot distinguish PID 1 collisions',
}, t => {
    const repo = repository(t);
    const { registry } = seedRegistry(t, repo, { seen: true });
    const lock = path.join(path.dirname(repo.registryPath), '.registry.lock');
    const fsWrite = fs.writeFileSync;
    let owner;
    t.mock.method(fs, 'writeFileSync', function (target, bytes, ...args) {
        const result = fsWrite.call(this, target, bytes, ...args);
        if (typeof target === 'number' && fs.existsSync(lock)) {
            owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
        }
        return result;
    });
    registry.setPreferredBaseBranch('next');
    assert.equal(owner.pid, process.pid);
    // A token is not mapped to a process. Two different PID 1 processes can
    // be alive under the same kernel boot, so the namespace must be recorded.
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const namespaceInode = String(fs.statSync('/proc/self/ns/pid').ino);
    const fields = Object.values(owner).map(String);
    assert.ok(fields.includes(bootId), 'the lock must identify the kernel boot');
    assert.ok(fields.includes(namespaceInode), 'the lock must distinguish PID namespaces');
});
