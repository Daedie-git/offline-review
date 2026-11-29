import * as vscode from 'vscode';
import { registerAll } from './registerAll';
import { ReviewCommentController } from '../comments/commentController';
import { ReviewFileDecorationProvider } from '../decorations/fileDecorationProvider';
import { ReviewRegistry } from '../services/reviewRegistry';
import { ReviewSession } from '../session/reviewSession';
import { StorageService } from '../storage/storageService';
import { formatReviewLabel, Review } from '../types';
import { findOpenDocument } from '../util/editor';
import { errorMessage } from '../util/guards';
import { BranchSelectorWebviewProvider } from '../views/branchSelectorWebviewProvider';
import { ChangedFilesProvider, FileChangeItem } from '../views/changedFilesProvider';
import { CommentFileItem, ReviewCommentsProvider } from '../views/reviewCommentsProvider';
import { ReviewItem, ReviewsProvider } from '../views/reviewsProvider';
import { SuggestChangePanel } from '../views/suggestChangePanel';
import { commentFilePath } from './commentCommands';

export interface ReviewCommandDependencies {
    readonly extensionUri: vscode.Uri;
    readonly session: ReviewSession;
    readonly reviewRegistry: ReviewRegistry;
    readonly storageService: StorageService;
    readonly changedFilesProvider: ChangedFilesProvider;
    readonly changedFilesTreeView: vscode.TreeView<vscode.TreeItem>;
    readonly commentController: ReviewCommentController;
    readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    readonly reviewsProvider: ReviewsProvider;
    readonly reviewCommentsProvider: ReviewCommentsProvider;
    readonly fileDecorationProvider: ReviewFileDecorationProvider;
}

/** Review lifecycle, changed-file, diff and suggestion commands. */
export function registerReviewCommands({
    extensionUri,
    session,
    reviewRegistry,
    storageService,
    changedFilesProvider,
    changedFilesTreeView,
    commentController,
    branchSelectorProvider,
    reviewsProvider,
    reviewCommentsProvider,
    fileDecorationProvider,
}: ReviewCommandDependencies): vscode.Disposable[] {
    const mutate = (change: () => void, label = 'Offline Review'): boolean => {
        try {
            change();
            return true;
        } catch (error: unknown) {
            vscode.window.showErrorMessage(`${label}: ${errorMessage(error)}`);
            return false;
        }
    };

    return registerAll(register => {
        register('localPrReview.createReview', () => branchSelectorProvider.getMode() === 'uncommitted'
            ? session.reviewUncommitted() : session.reviewActiveBranch());
        register('localPrReview.reviewUncommitted', () => session.reviewUncommitted());
        register('localPrReview.reviewActiveBranch', () => session.reviewActiveBranch());
        register('localPrReview.selectWorktree', (root: string) => session.selectWorktree(root));
        register(
            'localPrReview.activateReview',
            async (item: ReviewItem | Review | string | undefined) => {
                const reviewId = item instanceof ReviewItem
                    ? item.review.id
                    : typeof item === 'string'
                        ? item
                        : item?.id;
                const review = reviewId
                    ? reviewRegistry.getReviewById(reviewId)
                    : undefined;
                return review ? session.activateReviewFromUi(review) : 'failed';
            }
        );
        register(
            'localPrReview.deleteReview',
            async (item?: ReviewItem | string) => {
                const reviewId = typeof item === 'string' ? item : item?.review.id;
                const review = reviewId
                    ? reviewRegistry.getReviewById(reviewId)
                    : reviewRegistry.getActiveReview();
                if (!review) {
                    vscode.window.showInformationMessage('No review to delete.');
                    return;
                }
                return session.confirmChange(
                    `Delete review "${formatReviewLabel(review)}"? This also deletes its comments.`, 'Delete', async work => {
                        reviewRegistry.reloadFromDisk();
                        if (!session.canMutateReview(review.id) || !reviewRegistry.getReviewById(review.id)) return 'failed';
                        work.targetReviewId = review.id;
                        const wasActive = reviewRegistry.getActiveReview()?.id === review.id;
                        // Delete first: a confirmed deletion always happens. The
                        // premise read after it sees the same checkout, since no
                        // follow can run while this request owns the session.
                        if (!mutate(() => reviewRegistry.deleteReview(review.id))) return 'failed';
                        if (wasActive) return session.clearReviewUi(work, true);
                        // Exclusions are recorded synchronously at the deletion;
                        // the premise read afterwards only refines them.
                        await session.resolveDeletionPremise(review, session.reviewDeleted(review));
                        reviewsProvider.refresh();
                        reviewCommentsProvider.refresh();
                        fileDecorationProvider.refresh();
                        return 'applied';
                    }
                );
            }
        );
        register('localPrReview.clearActiveReview', async () => {
            const active = reviewRegistry.getActiveReview();
            if (!active) {
                vscode.window.showInformationMessage('No active review to clear.');
                return 'failed';
            }
            return session.confirmChange(`Clear active review "${formatReviewLabel(active)}" and its comments?`, 'Clear', async work => {
                reviewRegistry.reloadFromDisk();
                if (!session.canMutateReview(active.id) || reviewRegistry.getActiveReview()?.id !== active.id) {
                    vscode.window.showInformationMessage('The active review changed; nothing was cleared.');
                    return 'failed';
                }
                work.targetReviewId = active.id;
                if (!mutate(() => reviewRegistry.deleteReview(active.id))) return 'failed';
                const result = await session.clearReviewUi(work, true);
                if (work.current) vscode.window.showInformationMessage('Active review cleared.');
                return result;
            });
        });
        register('localPrReview.clearAllReviews', async () => {
            const targets = new Set(reviewRegistry.listReviews().map(review => review.id));
            const count = targets.size;
            if (count === 0) {
                vscode.window.showInformationMessage('No reviews to clear.');
                return 'failed';
            }
            return session.confirmChange(
                `Clear all ${count} offline review${count === 1 ? '' : 's'} and their comments?`, 'Clear all', async work => {
                    if ([...targets].some(id => !session.canMutateReview(id))) return 'failed';
                    if (!mutate(() => reviewRegistry.clearAllReviews(targets))) return 'failed';
                    const result = await session.clearReviewUi(work, true);
                    if (work.current) vscode.window.showInformationMessage('Confirmed reviews and their comments cleared.');
                    return result;
                }
            );
        });
        register('localPrReview.refreshFiles', () => session.refreshFiles());
        register('localPrReview.expandAll', async () => {
            for (const item of changedFilesProvider.getAllExpandableItems()) {
                try {
                    await changedFilesTreeView.reveal(item, {
                        expand: true,
                        select: false,
                        focus: false,
                    });
                } catch {
                    // Tree contents may have changed while expanding.
                }
            }
        });
        register(
            'localPrReview.goToFileComment',
            async (argument?: FileChangeItem | vscode.Uri) => {
                const uri = argument instanceof vscode.Uri
                    ? argument
                    : vscode.window.activeTextEditor?.document.uri;
                const item = argument instanceof FileChangeItem ? argument
                    : uri ? changedFilesProvider.getFileItemForUri(uri) : undefined;
                if (!item || item.diffPlan !== changedFilesProvider.getDiffPlan()) {
                    vscode.window.showInformationMessage('Open a file from the current review first.');
                    return;
                }
                const thread = await commentController.pickFileComment(item.commentUri);
                if (!thread?.range || item.diffPlan !== changedFilesProvider.getDiffPlan()) {
                    return;
                }
                await vscode.commands.executeCommand('localPrReview.openDiff', item);
                if (item.diffPlan !== changedFilesProvider.getDiffPlan()) {
                    return;
                }
                thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
                const editor = vscode.window.visibleTextEditors.find(candidate =>
                    candidate.document.uri.toString() === thread.uri.toString()
                ) ?? await vscode.window.showTextDocument(thread.uri);
                editor.selection = new vscode.Selection(thread.range.start, thread.range.start);
                editor.revealRange(thread.range, vscode.TextEditorRevealType.InCenter);
            }
        );
        register(
            'localPrReview.openFile',
            async (item: FileChangeItem) => {
                await vscode.window.showTextDocument(vscode.Uri.joinPath(
                    vscode.Uri.file(item.diffPlan.worktreeRoot),
                    item.fileChange.filePath
                ));
            }
        );
        register(
            'localPrReview.openDiff',
            async (item: FileChangeItem) => {
                const review = reviewRegistry.getReviewById(item.diffPlan.reviewId);
                const title = review
                    ? `${item.fileChange.filePath} (${formatReviewLabel(review)})`
                    : item.fileChange.filePath;
                await vscode.commands.executeCommand(
                    'vscode.diff',
                    item.leftUri,
                    item.rightUri,
                    title
                );
                commentController.loadThreadsForFile(
                    item.commentUri,
                    item.fileChange.filePath,
                    item.diffPlan
                );
            }
        );
        register('localPrReview.openAllDiffs', async () => {
            const files = changedFilesProvider.getAllFileItems();
            if (files.length === 0) {
                vscode.window.showInformationMessage('No changed files to show.');
                return;
            }
            const plan = changedFilesProvider.getDiffPlan();
            const review = plan ? reviewRegistry.getReviewById(plan.reviewId) : undefined;
            const resources = files.map(item => [
                item.leftUri,
                item.rightUri,
                undefined,
            ] as [vscode.Uri, vscode.Uri, undefined]);
            try {
                await vscode.commands.executeCommand(
                    'vscode.changes',
                    `Review: ${review ? formatReviewLabel(review) : 'changed files'}`,
                    resources
                );
            } catch (error: unknown) {
                vscode.window.showErrorMessage(
                    `Multi-diff editor failed: ${errorMessage(error)}`
                );
            }
        });
        register('localPrReview.refreshPrs', () => {
            reviewsProvider.refresh();
        });
        register('localPrReview.refreshComments', () => session.reloadCommentsFromDisk());
        register(
            'localPrReview.suggestChange',
            async (reply: vscode.CommentReply) => {
                try {
                    const range = reply.thread.range;
                    if (!range) {
                        vscode.window.showWarningMessage(
                            'Select a line range in the diff to suggest a change.'
                        );
                        return;
                    }
                    const filePath = commentFilePath(reply.thread.uri);
                    const pendingReviewId = reply.thread.comments.length === 0
                        ? commentController.captureNewThreadReviewId(reply.thread.uri, filePath)
                        : undefined;
                    const document = findOpenDocument(reply.thread.uri)
                        ?? await vscode.workspace.openTextDocument(reply.thread.uri);
                    if (document.uri.toString() !== reply.thread.uri.toString()) {
                        throw new Error('The review document changed while the suggestion was opening');
                    }
                    const normalized = new vscode.Range(
                        range.start.line,
                        0,
                        range.end.line,
                        document.lineAt(range.end.line).text.length
                    );
                    const body = await SuggestChangePanel.show(
                        extensionUri,
                        document.getText(normalized),
                        filePath
                    );
                    if (body === undefined) {
                        if (reply.thread.comments.length === 0) {
                            reply.thread.dispose();
                        }
                        return;
                    }
                    if (reply.thread.comments.length === 0) {
                        await commentController.createThread(
                            reply.thread.uri,
                            range,
                            body,
                            filePath,
                            reply.thread,
                            pendingReviewId,
                            document
                        );
                    } else {
                        commentController.addReply(reply.thread, body);
                    }
                    session.refreshCommentUi();
                } catch (error: unknown) {
                    vscode.window.showErrorMessage(
                        `Failed to add suggestion: ${errorMessage(error)}`
                    );
                }
            }
        );
        register(
            'localPrReview.deleteCommentsFile',
            async (item: CommentFileItem | string) => {
                const reviewId = typeof item === 'string' ? item : item.reviewId;
                const review = reviewRegistry.getReviewById(reviewId);
                if (!review) {
                    return;
                }
                return session.confirmChange(`Delete all comments for "${formatReviewLabel(review)}"?`, 'Delete', async work => {
                    if (!session.canMutateReview(reviewId)) return 'failed';
                    work.targetReviewId = reviewId;
                    if (!mutate(() => { storageService.deleteCommentsForReview(reviewId); }, 'Could not delete comments')) {
                        return 'failed';
                    }
                    if (reviewRegistry.getActiveReview()?.id === reviewId) {
                        return session.transitionToReview(review, { ensureCommentsFile: false }, work);
                    }
                    reviewCommentsProvider.refresh();
                    return 'applied';
                });
            }
        );
    });
}
