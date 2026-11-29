import * as vscode from 'vscode';
import { registerAll } from './registerAll';
import { WorkspaceCommentStorage } from '../workspaceComments/storage';
import { CodeCommentThreadItem } from '../workspaceComments/provider';
import { WorkspaceCommentOpener } from '../workspaceComments/wiring';

export interface WorkspaceCommentCommandDependencies {
    readonly workspaceCommentStorage: WorkspaceCommentStorage;
    readonly workspaceCommentOpener: WorkspaceCommentOpener;
    readonly reloadWorkspaceComments: () => void;
    readonly reportWorkspaceCommentFailure: (operation: string, error: unknown) => void;
}

/** Refresh, clear and open commands of the Code Comments view. */
export function registerWorkspaceCommentViewCommands({
    workspaceCommentStorage,
    workspaceCommentOpener,
    reloadWorkspaceComments,
    reportWorkspaceCommentFailure,
}: WorkspaceCommentCommandDependencies): vscode.Disposable[] {
    return registerAll(register => {
        register('localPrReview.refreshCodeComments', () => {
            reloadWorkspaceComments();
        });
        register('localPrReview.clearCodeComments', async () => {
            try {
                if (workspaceCommentStorage.load().threads.length === 0) {
                    vscode.window.showInformationMessage('No workspace code comments to clear.');
                    return;
                }
                const answer = await vscode.window.showWarningMessage(
                    'Clear all workspace code comments? Review comments are not affected.',
                    { modal: true },
                    'Clear'
                );
                if (answer === 'Clear') {
                    workspaceCommentStorage.clear();
                    reloadWorkspaceComments();
                }
            } catch (error: unknown) {
                reportWorkspaceCommentFailure('clear', error);
            }
        });
        register(
            'localPrReview.openCodeComment',
            async (item: CodeCommentThreadItem) => {
                try {
                    const opened = await workspaceCommentOpener.open(
                        item.report.id,
                        item.report.filePath
                    );
                    const editor = await vscode.window.showTextDocument(opened.document);
                    if (opened.report.anchorStatus === 'reanchored') {
                        vscode.window.showInformationMessage(
                            `Workspace code comment reanchored from lines ${opened.report.startLine + 1}-${opened.report.endLine + 1} `
                                + `to ${opened.range.start.line + 1}-${opened.range.end.line + 1}.`
                        );
                    }
                    editor.selection = new vscode.Selection(
                        opened.range.start,
                        opened.range.end
                    );
                    editor.revealRange(
                        opened.range,
                        vscode.TextEditorRevealType.InCenterIfOutsideViewport
                    );
                } catch (error: unknown) {
                    reportWorkspaceCommentFailure('open', error);
                }
            }
        )
    });
}
