import * as vscode from 'vscode';
import { registerAll } from './registerAll';
import { ReviewCommentController } from '../comments/commentController';
import { ReviewFileDecorationProvider } from '../decorations/fileDecorationProvider';
import { GitFileContentProvider } from '../git/gitFileContentProvider';
import { GitService } from '../git/gitService';
import { ReviewRegistry } from '../services/reviewRegistry';
import { ReviewTransitionCoordinator } from '../services/reviewTransitionCoordinator';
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
    readonly gitService: GitService;
    readonly reviewRegistry: ReviewRegistry;
    readonly storageService: StorageService;
    readonly transitionCoordinator: ReviewTransitionCoordinator;
    readonly changedFilesProvider: ChangedFilesProvider;
    readonly changedFilesTreeView: vscode.TreeView<vscode.TreeItem>;
    readonly commentController: ReviewCommentController;
    readonly branchSelectorProvider: BranchSelectorWebviewProvider;
    readonly reviewsProvider: ReviewsProvider;
    readonly reviewCommentsProvider: ReviewCommentsProvider;
    readonly fileDecorationProvider: ReviewFileDecorationProvider;
    readonly gitFileContentProvider: GitFileContentProvider;
}

/** Review lifecycle, changed-file, diff and suggestion commands. */
export function registerReviewCommands({
    extensionUri,
    session,
    gitService,
    reviewRegistry,
    storageService,
    transitionCoordinator,
    changedFilesProvider,
    changedFilesTreeView,
    commentController,
    branchSelectorProvider,
    reviewsProvider,
    reviewCommentsProvider,
    fileDecorationProvider,
    gitFileContentProvider,
}: ReviewCommandDependencies): vscode.Disposable[] {
    /** Run a registry change for a reserved generation; settle it if it throws. */
    const settleOnFailure = (generation: number, change: () => void): boolean => {
        try {
            change();
            return true;
        } catch (error: unknown) {
            session.settleTransition(generation);
            vscode.window.showErrorMessage(`Offline Review: ${errorMessage(error)}`);
            return false;
        }
    };

    return registerAll(register => {
        register('localPrReview.createReview', async () => {
            if (branchSelectorProvider.getMode() === 'uncommitted') {
                await session.reviewUncommitted();
            } else {
                await session.reviewActiveBranch();
            }
        });
        register('localPrReview.reviewUncommitted', async () => {
            await session.reviewUncommitted();
        });
        register('localPrReview.reviewActiveBranch', async () => {
            await session.reviewActiveBranch();
        });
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
                if (review) {
                    await session.activateReviewFromUi(review);
                }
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
                const answer = await vscode.window.showWarningMessage(
                    `Delete review "${formatReviewLabel(review)}"? This also deletes its comments.`,
                    { modal: true },
                    'Delete'
                );
                if (answer !== 'Delete') {
                    return;
                }
                const wasActive = reviewRegistry.getActiveReview()?.id === review.id;
                if (wasActive) {
                    const generation = transitionCoordinator.beginTransition();
                    if (!settleOnFailure(generation, () => reviewRegistry.deleteReview(review.id))) {
                        return;
                    }
                    await session.clearReviewUi(generation, true);
                } else {
                    reviewRegistry.deleteReview(review.id);
                    session.cancelPendingOpenFor(review.id);
                    reviewsProvider.refresh();
                    reviewCommentsProvider.refresh();
                    fileDecorationProvider.refresh();
                }
            }
        );
        register('localPrReview.clearActiveReview', async () => {
            const active = reviewRegistry.getActiveReview();
            if (!active) {
                vscode.window.showInformationMessage('No active review to clear.');
                return;
            }
            const answer = await vscode.window.showWarningMessage(
                `Clear active review "${formatReviewLabel(active)}" and its comments?`,
                { modal: true },
                'Clear'
            );
            if (answer !== 'Clear') {
                return;
            }
            if (reviewRegistry.getActiveReview()?.id !== active.id) {
                vscode.window.showInformationMessage(
                    'The active review changed; nothing was cleared.'
                );
                return;
            }
            const generation = transitionCoordinator.beginTransition();
            if (!settleOnFailure(generation, () => reviewRegistry.deleteReview(active.id))) {
                return;
            }
            await session.clearReviewUi(generation, true);
            vscode.window.showInformationMessage('Active review cleared.');
        });
        register('localPrReview.clearAllReviews', async () => {
            const count = reviewRegistry.listReviews().length;
            if (count === 0) {
                vscode.window.showInformationMessage('No reviews to clear.');
                return;
            }
            const answer = await vscode.window.showWarningMessage(
                `Clear all ${count} offline review${count === 1 ? '' : 's'} and their comments?`,
                { modal: true },
                'Clear all'
            );
            if (answer !== 'Clear all') {
                return;
            }
            const generation = transitionCoordinator.beginTransition();
            if (!settleOnFailure(generation, () => reviewRegistry.clearAllReviews())) {
                return;
            }
            await session.clearReviewUi(generation, true);
            vscode.window.showInformationMessage('All reviews and comments cleared.');
        });
        register('localPrReview.refreshFiles', async () => {
            const plan = changedFilesProvider.getDiffPlan();
            if (plan?.kind === 'worktree') {
                gitFileContentProvider.refreshAllWorkingTree(plan.worktreeRoot);
            }
            if (await session.retryActiveReview()) {
                return; // e.g. after a failed restore: retry the saved review itself
            }
            const active = reviewRegistry.getActiveReview();
            if (!active) {
                const comparisonReview = session.getComparisonReview();
                if (comparisonReview) {
                    const generation = transitionCoordinator.beginTransition();
                    try {
                        const prepared = await changedFilesProvider.prepareRefresh({
                            ...comparisonReview, reviewedFiles: [],
                        });
                        if (transitionCoordinator.isCurrent(generation)) {
                            changedFilesProvider.applyPreparedState(prepared);
                        }
                    } catch (error: unknown) {
                        if (transitionCoordinator.isCurrent(generation)) {
                            vscode.window.showErrorMessage(`Could not refresh comparison: ${errorMessage(error)}`);
                        }
                    } finally {
                        session.settleTransition(generation);
                    }
                    return;
                }
                vscode.window.showInformationMessage(
                    'No active review. Choose a review mode to create one.'
                );
                return;
            }
            if (active.mode === 'branch'
                && plan?.worktreeRoot === gitService.getSelectedWorktreeRoot()) {
                await session.transitionToReview(active, { showError: false });
            } else if (active.mode === 'uncommitted') {
                await session.reviewUncommitted({ quiet: true });
            } else {
                await session.reviewActiveBranch({ quiet: true });
            }
        });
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
        register('localPrReview.refreshComments', () => {
            session.reloadCommentsFromDisk();
        });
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
                const answer = await vscode.window.showWarningMessage(
                    `Delete all comments for "${formatReviewLabel(review)}"?`,
                    { modal: true },
                    'Delete'
                );
                if (answer !== 'Delete') {
                    return;
                }
                const generation = transitionCoordinator.beginTransition();
                try {
                    storageService.deleteCommentsForReview(reviewId);
                } catch (error: unknown) {
                    session.settleTransition(generation);
                    vscode.window.showErrorMessage(
                        `Could not delete comments: ${errorMessage(error)}`
                    );
                    return;
                }
                if (reviewRegistry.getActiveReview()?.id === reviewId) {
                    await session.transitionToReview(review, {
                        ensureCommentsFile: false,
                    }, generation);
                } else {
                    reviewCommentsProvider.refresh();
                    session.settleTransition(generation);
                }
            }
        );
    });
}
