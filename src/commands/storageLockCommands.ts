import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { describeFileLock, FileLockEntry, inspectFileLock, isLiveFileLock, resetFileLocks } from '../util/fileLock';
import { errorMessage, isMissing, isUuid } from '../util/guards';

let resetting = false;

function storageLocks(workspaceRoot: string): FileLockEntry[] {
    const storage = path.join(workspaceRoot, '.vscode', 'offline-reviews');
    const reviews = path.join(storage, 'reviews');
    // A reset must not traverse a symlink installed in the storage hierarchy.
    for (const directory of [path.dirname(storage), storage, reviews]) {
        try {
            if (!fs.lstatSync(directory).isDirectory()) throw new Error(`Unsafe storage directory: ${directory}`);
        } catch (error: unknown) {
            if (!isMissing(error)) throw error;
        }
    }
    const paths = ['.registry.lock', '.workspace-comments.lock']
        .flatMap(name => [path.join(storage, name), path.join(storage, `${name}.reclaim`)]);
    try {
        for (const name of fs.readdirSync(reviews)) {
            const match = /^\.(.+)\.lock(?:\.reclaim)?$/.exec(name);
            if (match && isUuid(match[1])) paths.push(path.join(reviews, name));
        }
    } catch (error: unknown) {
        if (!isMissing(error)) throw error;
    }
    return paths.flatMap(filePath => {
        const entry = inspectFileLock(filePath);
        return entry ? [entry] : [];
    });
}

export function registerStorageLockReset(workspaceRoot: string): vscode.Disposable {
    return vscode.commands.registerCommand('localPrReview.resetStorageLock', async () => {
        if (resetting) return;
        resetting = true;
        try {
            const entries = storageLocks(workspaceRoot);
            if (!entries.length) {
                vscode.window.showInformationMessage('Offline Review: no storage locks to reset.');
                return;
            }
            // A live PID cannot prove ownership: after a crash the PID may be
            // reused by an unrelated process. Overriding needs explicit consent.
            const live = entries.filter(isLiveFileLock);
            if (live.length) {
                const override = await vscode.window.showWarningMessage(
                    'A process with the recorded owner PID is still running. If it is an Offline Review window, '
                        + 'close it instead. Reset only if that PID now belongs to an unrelated process.',
                    { modal: true, detail: live.map(entry => describeFileLock(entry)).join('\n') },
                    'The PID Is Unrelated'
                );
                if (override !== 'The PID Is Unrelated') return;
            }
            const answer = await vscode.window.showWarningMessage(
                'Stop Offline Review in every window on every host sharing this workspace before resetting. '
                    + 'No other writer or reset may run during this operation.',
                {
                    modal: true,
                    detail: entries.map(entry => `${path.relative(workspaceRoot, entry.path)} (${describeFileLock(entry)})`).join('\n'),
                },
                'Reset Storage Locks'
            );
            if (answer !== 'Reset Storage Locks') return;
            const confirmed = new Set(entries.map(entry => entry.path));
            if (storageLocks(workspaceRoot).some(entry => !confirmed.has(entry.path))) {
                throw new Error('A new storage lock appeared since confirmation.');
            }
            resetFileLocks(entries, live.length > 0);
            vscode.window.showInformationMessage('Offline Review: storage locks reset.');
        } catch (error: unknown) {
            vscode.window.showErrorMessage(`Offline Review: ${errorMessage(error)}`);
        } finally {
            resetting = false;
        }
    });
}
