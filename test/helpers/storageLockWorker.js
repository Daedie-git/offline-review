'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { installVscodeMock } = require('./vscodeMock');

const input = JSON.parse(process.argv[2]);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const send = (type, details = {}) => process.send({ type, ...details });

function hold() {
    send('held');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(input.gate)) {
        if (Date.now() >= deadline) throw new Error('parent did not release the gate');
        Atomics.wait(sleeper, 0, 0, 5);
    }
}

const open = fs.openSync;
let contended = false;
fs.openSync = function (file, flags, ...args) {
    if (flags === 'wx' && file === input.beforeWx) hold();
    try {
        const fd = open.call(this, file, flags, ...args);
        if (flags === 'wx' && file === input.crashAfterWx) process.exit(0);
        return fd;
    } catch (error) {
        if (!contended && flags === 'wx' && file === input.notifyContention && error.code === 'EEXIST') {
            contended = true;
            send('contended');
        }
        throw error;
    }
};

for (const [method, target] of [['mkdirSync', input.beforeMkdir], ['rmSync', input.beforeRemove]]) {
    if (!target) continue;
    const original = fs[method];
    fs[method] = function (file, ...args) {
        if (file === target) hold();
        return original.call(this, file, ...args);
    };
}

if (input.probeFailure === 'EPERM') {
    const kill = process.kill;
    process.kill = function (pid, signal) {
        if (pid === input.ownerPid && signal === 0) throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
        return kill.call(this, pid, signal);
    };
} else if (input.probeFailure === 'procfs') {
    const read = fs.readFileSync;
    fs.readFileSync = function (file, ...args) {
        if (file === '/proc/sys/kernel/random/boot_id') throw Object.assign(new Error('procfs unreadable'), { code: 'EACCES' });
        return read.call(this, file, ...args);
    };
}

async function run() {
    const { operation, compiledRoot, root, lock, id } = input;
    if (operation === 'lock') {
        const { withFileLock } = require(path.join(compiledRoot, 'util/fileLock'));
        const start = performance.now();
        return withFileLock(lock, () => {
            if (input.crashInLock) process.exit(0);
            const entered = performance.now();
            if (input.gate && !input.beforeWx) hold();
            if (input.holdMs) {
                send('holding');
                Atomics.wait(sleeper, 0, 0, input.holdMs);
            }
            return { waitMs: entered - start, holdMs: performance.now() - entered };
        });
    }
    installVscodeMock(root);
    const { ReviewRegistry } = require(path.join(compiledRoot, 'services/reviewRegistry'));
    const registry = new ReviewRegistry({ getCommitHash: async () => 'a'.repeat(40) }, root);
    const { StorageService } = require(path.join(compiledRoot, 'storage/storageService'));
    const storage = new StorageService(registry);
    try {
        if (operation === 'write') {
            return storage.addThread(id, { kind: 'git', ref: 'a'.repeat(40), filePath: 'feature.txt' },
                'feature.txt', 0, 0, 'concurrent comment', 'Reviewer').id;
        }
        if (operation === 'delete') return registry.deleteReview(id);
        if (operation === 'clear') return registry.clearAllReviews(new Set(input.confirmed));
        if (operation === 'create') return (await registry.createBranchReview('main', input.branch)).id;
        throw new Error(`Unknown worker operation: ${operation}`);
    } finally {
        registry.dispose();
    }
}

run().then(value => send('result', { ok: true, value }), error => send('result', { ok: false, error: error.message }))
    .finally(() => process.disconnect());
