import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { describeFileLock, FileLockEntry, inspectFileLock, refuseLiveFileLock, resetFileLocks } from '../util/fileLock';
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
            entries.forEach(refuseLiveFileLock);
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
            resetFileLocks(entries);
            vscode.window.showInformationMessage('Offline Review: storage locks reset.');
        } catch (error: unknown) {
            vscode.window.showErrorMessage(`Offline Review: ${errorMessage(error)}`);
        } finally {
            resetting = false;
        }
    });
}
