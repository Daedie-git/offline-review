'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { built, compiledRoot, editor, gate, repository, seedRegistry, temporaryDirectory } = require('../helpers/raceFixtures');

const linux = { skip: process.platform !== 'linux' };

function worker(t, input) {
    const child = fork(require.resolve('../helpers/storageLockWorker'), [JSON.stringify({ ...input, compiledRoot })]);
    t.after(() => child.kill());
    const events = [];
    let wake;
    let ended = false;
    child.on('message', event => { events.push(event); wake?.(); });
    const exit = new Promise(resolve => child.once('exit', (code, signal) => {
        ended = true;
        wake?.();
        resolve({ code, signal });
    }));
    async function next(...types) {
        for (;;) {
            const index = events.findIndex(event => types.includes(event.type));
            if (index >= 0) return events.splice(index, 1)[0];
            if (ended) assert.fail(`worker exited without a ${types.join(' or ')} event`);
            await new Promise(resolve => { wake = resolve; });
        }
    }
    return { next, result: () => next('result'), exit };
}

async function leaveDeadLock(t, lock) {
    const owner = worker(t, { operation: 'lock', lock, crashInLock: true });
    assert.deepEqual(await owner.exit, { code: 0, signal: null });
    return JSON.parse(fs.readFileSync(lock, 'utf8'));
}

function lockPath(repo, name = '.registry.lock') {
    return path.join(path.dirname(repo.registryPath), name);
}

test('a worker starts without a POSIX file-lock path in the module cache', async t => {
    const keys = Object.keys;
    t.mock.method(Object, 'keys', object => {
        const names = keys(object);
        return object === require.cache ? names.filter(name => !name.endsWith('/util/fileLock.js')) : names;
    });
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    assert.equal((await worker(t, { operation: 'lock', lock }).result()).ok, true);
});

test('an unreadable held lock waits for release without trying to reclaim', t => {
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    const { withFileLock } = built('util/fileLock');
    fs.writeFileSync(lock, 'held by another account', { mode: 0o600 });
    const open = fs.openSync;
    let deniedReads = 0;
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (file === lock && flags !== 'wx' && deniedReads < 2) {
            if (++deniedReads === 2) fs.unlinkSync(lock); // The owner releases while the contender is waiting.
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        if (file === `${lock}.reclaim` && flags === 'wx') assert.fail('reclaiming an unreadable owner');
        return open(file, flags, ...args);
    });
    assert.equal(withFileLock(lock, () => 'acquired'), 'acquired');
    assert.equal(deniedReads, 2);
    assert.equal(fs.existsSync(lock), false);
});

test('an unreadable lock that remains held times out with an unknown owner', t => {
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    const { withFileLock } = built('util/fileLock');
    fs.writeFileSync(lock, 'held by another account', { mode: 0o600 });
    const open = fs.openSync;
    let attempts = 0;
    const blocked = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (file === lock) {
            if (flags !== 'wx') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
            attempts++;
        }
        return open(file, flags, ...args);
    });
    assert.throws(() => withFileLock(lock, () => assert.fail('acquired a held lock')),
        /busy in another process \(pid unknown, age unknown, host unknown\)/);
    assert.ok(attempts > 1);
    blocked.mock.restore();
    assert.equal(fs.readFileSync(lock, 'utf8'), 'held by another account');
});

for (const replaced of [false, true]) {
    test(`a failed owner-record write ${replaced ? 'preserves a replacement entry' : 'cleans up its own entry'}`, t => {
        const lock = path.join(temporaryDirectory(t), '.registry.lock');
        const { withFileLock } = built('util/fileLock');
        const write = fs.writeFileSync;
        let inject = true;
        t.mock.method(fs, 'writeFileSync', (file, ...args) => {
            if (typeof file === 'number' && inject) {
                inject = false;
                write(file, '{');
                if (replaced) {
                    fs.renameSync(lock, `${lock}.replaced`);
                    write(lock, 'replacement');
                }
                throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
            }
            return write(file, ...args);
        });
        assert.throws(() => withFileLock(lock, () => assert.fail('acquired without publishing a record')), /disk full/);
        if (replaced) {
            assert.equal(fs.readFileSync(lock, 'utf8'), 'replacement');
        } else {
            assert.equal(fs.existsSync(lock), false);
            assert.equal(withFileLock(lock, () => 'acquired'), 'acquired');
        }
    });
}

for (const field of ['bootId', 'pidNamespace']) {
    test(`a contender cannot reclaim a dead PID from a different ${field}`, linux, async t => {
        const lock = path.join(temporaryDirectory(t), '.registry.lock');
        const record = await leaveDeadLock(t, lock);
        record[field] = field === 'bootId' ? randomUUID() : String(BigInt(record.pidNamespace) + 1n);
        fs.writeFileSync(lock, JSON.stringify(record));
        const result = await worker(t, { operation: 'lock', lock }).result();
        assert.equal(result.ok, false);
        assert.match(result.error, new RegExp(`pid ${record.pid}, age \\d+s, host `));
        assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), record);
    });
}

test('another process reclaims a provably dead same-boot, same-namespace owner', linux, async t => {
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    const dead = await leaveDeadLock(t, lock);
    assert.equal(dead.bootId, fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
    assert.equal(dead.pidNamespace, String(fs.statSync('/proc/self/ns/pid', { bigint: true }).ino));
    assert.equal((await worker(t, { operation: 'lock', lock }).result()).ok, true);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(`${lock}.reclaim`), false);
});

for (const probeFailure of ['EPERM', 'procfs']) {
    test(`${probeFailure} cannot authorize reclaim of a stale lock`, linux, async t => {
        const lock = path.join(temporaryDirectory(t), '.registry.lock');
        const record = await leaveDeadLock(t, lock);
        const result = await worker(t, { operation: 'lock', lock, probeFailure, ownerPid: record.pid }).result();
        assert.equal(result.ok, false);
        assert.match(result.error, /busy in another process/);
        assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), record);
    });
}

test('a live owner blocks acquisition and is not reset unless the PID is declared unrelated', linux, async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    const lock = lockPath(repo);
    const release = path.join(repo.root, '.git', 'release');
    const owner = worker(t, { operation: 'lock', lock, gate: release });
    await owner.next('held');
    const contents = fs.readFileSync(lock);
    const asked = [];
    ui.vscode.window.showWarningMessage = async message => { asked.push(message); return undefined; };
    await ui.command('resetStorageLock');
    assert.equal(asked.length, 1, 'only the live-PID warning is shown');
    assert.match(asked[0], /still running/);
    const contender = await worker(t, { operation: 'lock', lock }).result();
    assert.equal(contender.ok, false);
    assert.deepEqual(fs.readFileSync(lock), contents);
    fs.writeFileSync(release, '');
    assert.equal((await owner.result()).ok, true);
});

test('Reset clears a lock whose recorded PID was reused by an unrelated live process', linux, async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    const lock = lockPath(repo);
    const record = await leaveDeadLock(t, lock);
    // An unrelated live process now has the owner's PID: here, this test process.
    fs.writeFileSync(lock, `${JSON.stringify({ ...record, pid: process.pid })}\n`);
    const asked = [];
    ui.vscode.window.showWarningMessage = async (message, _options, ...choices) => { asked.push(message); return choices[0]; };
    await ui.command('resetStorageLock');
    assert.equal(asked.length, 2, 'the live-PID override and the quiescence confirmation');
    assert.match(asked[0], /still running/);
    assert.equal(fs.existsSync(lock), false);
    assert.equal(built('util/fileLock').withFileLock(lock, () => 'acquired'), 'acquired');
});

test('a delayed second reclaimer revalidates the token and does not unlink a live new owner', linux, async t => {
    const root = temporaryDirectory(t);
    const lock = path.join(root, '.registry.lock');
    await leaveDeadLock(t, lock);
    const resumeReclaim = path.join(root, 'resume-reclaim');
    const late = worker(t, { operation: 'lock', lock, gate: resumeReclaim, beforeWx: `${lock}.reclaim` });
    await late.next('held'); // It read the dead owner, but has not claimed the marker.
    const releaseNew = path.join(root, 'release-new');
    const winner = worker(t, { operation: 'lock', lock, gate: releaseNew });
    await winner.next('held');
    const replacement = fs.readFileSync(lock);
    fs.writeFileSync(resumeReclaim, '');
    assert.equal((await late.result()).ok, false);
    assert.deepEqual(fs.readFileSync(lock), replacement);
    fs.writeFileSync(releaseNew, '');
    assert.equal((await winner.result()).ok, true);
});

for (const marker of [false, true]) {
    test(`a crash immediately after ${marker ? 'reclaim-marker' : 'lock'} wx requires manual reset`, marker ? linux : {}, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        await ui.activate();
        const lock = lockPath(repo);
        const crashed = marker ? `${lock}.reclaim` : lock;
        if (marker) await leaveDeadLock(t, lock);
        const workerExit = await worker(t, { operation: 'lock', lock, crashAfterWx: crashed }).exit;
        assert.deepEqual(workerExit, { code: 0, signal: null });
        assert.equal(fs.statSync(crashed).size, 0);
        if (marker) fs.unlinkSync(lock); // Also cover an orphan marker with no lock behind it.
        const old = new Date(0);
        fs.utimesSync(crashed, old, old);
        const blocked = await worker(t, { operation: 'lock', lock }).result();
        assert.equal(blocked.ok, false);
        assert.equal(fs.existsSync(crashed), true);
        ui.vscode.window.showWarningMessage = async message => {
            assert.match(message, /every window on every host sharing this workspace/);
            return 'Reset Storage Locks';
        };
        await ui.command('resetStorageLock');
        assert.equal(fs.existsSync(crashed), false);
        assert.equal((await worker(t, { operation: 'lock', lock }).result()).ok, true);
    });
}

for (const changedEntry of ['token', 'marker']) {
    test(`reset serializes dialogs and refuses a changed ${changedEntry}`, async t => {
        const repo = repository(t);
        const ui = editor(t, repo);
        await seedRegistry(t, repo).review();
        await ui.activate();
        const lock = lockPath(repo);
        const marker = `${lock}.reclaim`;
        const record = { version: 2, token: randomUUID(), pid: 1, host: 'unknown-host', createdAt: Date.now() };
        fs.writeFileSync(lock, JSON.stringify(record));
        fs.writeFileSync(marker, '');
        const dialog = gate();
        let prompts = 0;
        ui.vscode.window.showWarningMessage = async (_message, options) => {
            prompts++;
            assert.match(options.detail, /\.registry\.lock\.reclaim/);
            await dialog.wait();
            return 'Reset Storage Locks';
        };
        const resetting = ui.command('resetStorageLock');
        await dialog.entered;
        await ui.command('resetStorageLock');
        assert.equal(prompts, 1);
        const next = changedEntry === 'token' ? { ...record, token: randomUUID() } : record;
        if (changedEntry === 'token') fs.writeFileSync(lock, JSON.stringify(next));
        else fs.writeFileSync(marker, 'changed token-less marker');
        dialog.release();
        await resetting;
        assert.match(ui.notices.at(-1), /changed since confirmation/);
        assert.deepEqual(JSON.parse(fs.readFileSync(lock, 'utf8')), next);
        assert.equal(fs.readFileSync(marker, 'utf8'), changedEntry === 'token' ? '' : 'changed token-less marker');
    });
}

test('PID 1 from a different namespace is neither reclaimable nor proven live here', linux, async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    const lock = lockPath(repo);
    const record = await leaveDeadLock(t, lock);
    record.pid = 1;
    record.pidNamespace = String(BigInt(record.pidNamespace) + 1n);
    fs.writeFileSync(lock, JSON.stringify(record));
    const result = await worker(t, { operation: 'lock', lock }).result();
    assert.equal(result.ok, false);
    assert.match(result.error, /pid 1, age \d+s, host /);
    ui.vscode.window.showWarningMessage = async () => 'Reset Storage Locks';
    await ui.command('resetStorageLock');
    assert.equal(fs.existsSync(lock), false);
});

test('the editor warns once when it encounters a legacy lock', async t => {
    const repo = repository(t);
    const ui = editor(t, repo);
    await seedRegistry(t, repo).review();
    await ui.activate();
    const lock = lockPath(repo);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: 0, token: randomUUID() }));
    const warnings = [];
    ui.vscode.window.showWarningMessage = async message => { warnings.push(message); return 'Cancel'; };
    await ui.command('resetStorageLock');
    await ui.command('resetStorageLock');
    assert.equal(warnings.filter(message => /all windows must run the same offline review version/i.test(message)).length, 1);
    assert.equal(fs.existsSync(lock), true);
});

for (const first of ['write', 'delete']) {
    test(`delete and a comment write cannot leave an orphan when ${first} owns the registry first`, async t => {
        const repo = repository(t);
        const { registry, review } = seedRegistry(t, repo);
        const saved = await review();
        const dir = registry.getReviewDir(saved);
        const release = path.join(repo.root, '.git', 'release');
        const second = first === 'write' ? 'delete' : 'write';
        const owner = worker(t, {
            operation: first, root: repo.root, id: saved.id, gate: release,
            ...(first === 'write' ? { beforeMkdir: dir } : { beforeRemove: dir }),
        });
        await owner.next('held');
        const contender = worker(t, { operation: second, root: repo.root, id: saved.id, notifyContention: lockPath(repo) });
        assert.equal((await contender.next('contended', 'result')).type, 'contended');
        fs.writeFileSync(release, '');
        assert.equal((await owner.result()).ok, true);
        const result = await contender.result();
        assert.equal(result.ok, second === 'delete');
        if (second === 'write') assert.match(result.error, /no longer exists/);
        assert.deepEqual(repo.registry().reviews, []);
        assert.equal(fs.existsSync(dir), false);
    });
}

test('Clear All holds the registry through bucket deletion and excludes unconfirmed creations', async t => {
    const repo = repository(t);
    const { registry, review } = seedRegistry(t, repo);
    const saved = await review();
    const confirmed = [saved.id];
    const unconfirmed = await worker(t, { operation: 'create', root: repo.root, branch: 'not-confirmed' }).result();
    assert.equal(unconfirmed.ok, true);
    const release = path.join(repo.root, '.git', 'release');
    const dir = registry.getReviewDir(saved);
    const clear = worker(t, { operation: 'clear', root: repo.root, confirmed, beforeRemove: dir, gate: release });
    await clear.next('held');
    const common = { root: repo.root, notifyContention: lockPath(repo) };
    const create = worker(t, { ...common, operation: 'create', branch: 'created-during-clear' });
    const write = worker(t, { ...common, operation: 'write', id: saved.id });
    assert.equal((await create.next('contended', 'result')).type, 'contended');
    assert.equal((await write.next('contended', 'result')).type, 'contended');
    fs.writeFileSync(release, '');
    assert.equal((await clear.result()).ok, true);
    const rejected = await write.result();
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /no longer exists/);
    const created = await create.result();
    assert.equal(created.ok, true);
    assert.deepEqual(repo.registry().reviews.map(review => review.id).sort(), [unconfirmed.value, created.value].sort());
    assert.equal(repo.registry().activeReviewId, created.value);
    assert.equal(fs.existsSync(dir), false);
});

test('Clear All leaves every bucket untouched when a later review lock is held', async t => {
    const repo = repository(t);
    const { registry, review } = seedRegistry(t, repo);
    const firstCreated = await review();
    repo.git('branch', 'other');
    const secondCreated = await registry.createBranchReview('main', 'other', false);
    const data = repo.registry();
    const [first, blocked] = data.reviews.sort((a, b) => a.id.localeCompare(b.id));
    fs.writeFileSync(repo.registryPath, JSON.stringify(data));
    const { StorageService } = built('storage/storageService');
    const storage = new StorageService(registry);
    const files = [firstCreated, secondCreated].map(saved => {
        storage.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
            'feature.txt', 0, 0, 'keep this comment', 'Reviewer');
        return registry.getCommentsFilePath(saved);
    });
    const ui = editor(t, repo);
    await ui.activate();
    const snapshot = [repo.registryPath, ...files].map(file => fs.readFileSync(file));
    const bucketLock = saved => path.join(path.dirname(registry.getReviewDir(saved)), `.${saved.id}.lock`);
    fs.writeFileSync(bucketLock(blocked), 'held');
    ui.vscode.window.showWarningMessage = async () => 'Clear all';
    assert.equal(await ui.command('clearAllReviews'), 'failed');
    assert.match(ui.notices.at(-1), /busy in another process/);
    assert.equal(fs.existsSync(bucketLock(first)), false);
    assert.equal(fs.readFileSync(bucketLock(blocked), 'utf8'), 'held');
    assert.deepEqual([repo.registryPath, ...files].map(file => fs.readFileSync(file)), snapshot);
});

for (const change of ['creation', 'deletion']) {
    test(`a comment write publishes foreign membership ${change} after releasing the registry lock`, async t => {
        const repo = repository(t);
        const { registry, review } = seedRegistry(t, repo);
        const saved = await review();
        const foreign = seedRegistry(t, repo).registry;
        const events = [];
        registry.onDidChange(() => events.push({
            ids: registry.listReviews().map(item => item.id).sort(),
            lockHeld: fs.existsSync(lockPath(repo)),
        }));
        const { StorageService } = built('storage/storageService');
        const storage = new StorageService(registry);
        const write = () => storage.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
            'feature.txt', 0, 0, 'a comment', 'Reviewer');
        let ids;
        if (change === 'creation') {
            repo.git('branch', 'other');
            const other = await foreign.createBranchReview('main', 'other', false);
            ids = [saved.id, other.id].sort();
            write();
        } else {
            foreign.deleteReview(saved.id);
            ids = [];
            assert.throws(write, /no longer exists/);
            assert.equal(fs.existsSync(registry.getCommentsFilePath(saved)), false);
        }
        assert.deepEqual(registry.listReviews().map(item => item.id).sort(), ids);
        assert.deepEqual(events, [{ ids, lockHeld: false }]);
    });
}

for (const failure of ['unreadable', 'malformed']) {
    test(`comment publication rejects a ${failure} registry even with cached membership`, async t => {
        const repo = repository(t);
        const { registry, review } = seedRegistry(t, repo);
        const saved = await review();
        const { StorageService } = built('storage/storageService');
        const storage = new StorageService(registry);
        if (failure === 'malformed') {
            fs.writeFileSync(repo.registryPath, '{');
        } else {
            const read = fs.readFileSync;
            const exists = fs.existsSync;
            t.mock.method(fs, 'existsSync', file => file === repo.registryPath ? false : exists(file));
            t.mock.method(fs, 'readFileSync', (file, ...args) => {
                if (file === repo.registryPath) throw Object.assign(new Error('unreadable registry'), { code: 'EACCES' });
                return read(file, ...args);
            });
        }
        assert.throws(() => storage.addThread(saved.id, { kind: 'git', ref: repo.feature, filePath: 'feature.txt' },
            'feature.txt', 0, 0, 'not published', 'Reviewer'), /registry is malformed or unreadable/);
        assert.equal(fs.existsSync(registry.getCommentsFilePath(saved)), false);
    });
}

test('held locks keep no descriptors open, so Clear All scales past the fd limit', t => {
    const { withFileLocks } = built('util/fileLock');
    const directory = temporaryDirectory(t);
    const paths = Array.from({ length: 300 }, (_, index) => path.join(directory, `.${String(index).padStart(3, '0')}.lock`));
    const open = new Set();
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        const descriptor = openSync(file, flags, ...rest);
        if (flags === 'wx') open.add(descriptor);
        return descriptor;
    });
    t.mock.method(fs, 'closeSync', descriptor => { open.delete(descriptor); return closeSync(descriptor); });
    const held = withFileLocks(paths, () => ({ entries: paths.filter(file => fs.existsSync(file)).length, descriptors: open.size }));
    assert.deepEqual(held, { entries: 300, descriptors: 0 });
    assert.equal(paths.some(file => fs.existsSync(file)), false, 'every lock is released by token');
});

test('a release that hits the descriptor limit is retried by the next acquire', t => {
    const { withFileLock } = built('util/fileLock');
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    const openSync = fs.openSync;
    let exhausted = false;
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        if (exhausted && file === lock && flags !== 'wx') {
            exhausted = false;
            throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return openSync(file, flags, ...rest);
    });
    assert.equal(withFileLock(lock, () => { exhausted = true; return 'committed'; }), 'committed');
    assert.equal(fs.existsSync(lock), true, 'the failed release leaves the entry');
    assert.equal(withFileLock(lock, () => 'committed'), 'committed', 'the next acquire is not blocked by itself');
    assert.equal(fs.existsSync(lock), false);
});

test('a reclaim-marker release that hits the descriptor limit is retried', linux, async t => {
    const { withFileLock } = built('util/fileLock');
    const lock = path.join(temporaryDirectory(t), '.registry.lock');
    await leaveDeadLock(t, lock);
    const marker = `${lock}.reclaim`;
    const openSync = fs.openSync;
    let failed = false;
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        if (!failed && file === marker && flags !== 'wx') {
            failed = true;
            throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return openSync(file, flags, ...rest);
    });
    assert.equal(withFileLock(lock, () => 'applied'), 'applied');
    assert.ok(failed, 'the marker release was interrupted');
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(lock), false);
});
