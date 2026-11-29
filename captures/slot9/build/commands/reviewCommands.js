"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerReviewCommands = registerReviewCommands;
const vscode = __importStar(require("vscode"));
const registerAll_1 = require("./registerAll");
const types_1 = require("../types");
const editor_1 = require("../util/editor");
const guards_1 = require("../util/guards");
const changedFilesProvider_1 = require("../views/changedFilesProvider");
const reviewsProvider_1 = require("../views/reviewsProvider");
const suggestChangePanel_1 = require("../views/suggestChangePanel");
const commentCommands_1 = require("./commentCommands");
/** Review lifecycle, changed-file, diff and suggestion commands. */
function registerReviewCommands({ extensionUri, session, gitService, reviewRegistry, storageService, transitionCoordinator, changedFilesProvider, changedFilesTreeView, commentController, branchSelectorProvider, reviewsProvider, reviewCommentsProvider, fileDecorationProvider, gitFileContentProvider, }) {
    /** Run a registry change for a reserved generation; settle it if it throws. */
    const settleOnFailure = (generation, change) => {
        try {
            change();
            return true;
        }
        catch (error) {
            session.settleTransition(generation);
            vscode.window.showErrorMessage(`Offline Review: ${(0, guards_1.errorMessage)(error)}`);
            return false;
        }
    };
    return (0, registerAll_1.registerAll)(register => {
        register('localPrReview.createReview', async () => {
            if (branchSelectorProvider.getMode() === 'uncommitted') {
                await session.reviewUncommitted();
            }
            else {
                await session.reviewActiveBranch();
            }
        });
        register('localPrReview.reviewUncommitted', async () => {
            await session.reviewUncommitted();
        });
        register('localPrReview.reviewActiveBranch', async () => {
            await session.reviewActiveBranch();
        });
        register('localPrReview.activateReview', async (item) => {
            const reviewId = item instanceof reviewsProvider_1.ReviewItem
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
        });
        register('localPrReview.deleteReview', async (item) => {
            const reviewId = typeof item === 'string' ? item : item?.review.id;
            const review = reviewId
                ? reviewRegistry.getReviewById(reviewId)
                : reviewRegistry.getActiveReview();
            if (!review) {
                vscode.window.showInformationMessage('No review to delete.');
                return;
            }
            const answer = await vscode.window.showWarningMessage(`Delete review "${(0, types_1.formatReviewLabel)(review)}"? This also deletes its comments.`, { modal: true }, 'Delete');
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
            }
            else {
                reviewRegistry.deleteReview(review.id);
                session.cancelPendingOpenFor(review.id);
                reviewsProvider.refresh();
                reviewCommentsProvider.refresh();
                fileDecorationProvider.refresh();
            }
        });
        register('localPrReview.clearActiveReview', async () => {
            const active = reviewRegistry.getActiveReview();
            if (!active) {
                vscode.window.showInformationMessage('No active review to clear.');
                return;
            }
            const answer = await vscode.window.showWarningMessage(`Clear active review "${(0, types_1.formatReviewLabel)(active)}" and its comments?`, { modal: true }, 'Clear');
            if (answer !== 'Clear') {
                return;
            }
            if (reviewRegistry.getActiveReview()?.id !== active.id) {
                vscode.window.showInformationMessage('The active review changed; nothing was cleared.');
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
            const answer = await vscode.window.showWarningMessage(`Clear all ${count} offline review${count === 1 ? '' : 's'} and their comments?`, { modal: true }, 'Clear all');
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
                    }
                    catch (error) {
                        if (transitionCoordinator.isCurrent(generation)) {
                            vscode.window.showErrorMessage(`Could not refresh comparison: ${(0, guards_1.errorMessage)(error)}`);
                        }
                    }
                    finally {
                        session.settleTransition(generation);
                    }
                    return;
                }
                vscode.window.showInformationMessage('No active review. Choose a review mode to create one.');
                return;
            }
            if (active.mode === 'branch'
                && plan?.worktreeRoot === gitService.getSelectedWorktreeRoot()) {
                await session.transitionToReview(active, { showError: false });
            }
            else if (active.mode === 'uncommitted') {
                await session.reviewUncommitted({ quiet: true });
            }
            else {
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
                }
                catch {
                    // Tree contents may have changed while expanding.
                }
            }
        });
        register('localPrReview.goToFileComment', async (argument) => {
            const uri = argument instanceof vscode.Uri
                ? argument
                : vscode.window.activeTextEditor?.document.uri;
            const item = argument instanceof changedFilesProvider_1.FileChangeItem ? argument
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
            const editor = vscode.window.visibleTextEditors.find(candidate => candidate.document.uri.toString() === thread.uri.toString()) ?? await vscode.window.showTextDocument(thread.uri);
            editor.selection = new vscode.Selection(thread.range.start, thread.range.start);
            editor.revealRange(thread.range, vscode.TextEditorRevealType.InCenter);
        });
        register('localPrReview.openFile', async (item) => {
            await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.Uri.file(item.diffPlan.worktreeRoot), item.fileChange.filePath));
        });
        register('localPrReview.openDiff', async (item) => {
            const review = reviewRegistry.getReviewById(item.diffPlan.reviewId);
            const title = review
                ? `${item.fileChange.filePath} (${(0, types_1.formatReviewLabel)(review)})`
                : item.fileChange.filePath;
            await vscode.commands.executeCommand('vscode.diff', item.leftUri, item.rightUri, title);
            commentController.loadThreadsForFile(item.commentUri, item.fileChange.filePath, item.diffPlan);
        });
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
            ]);
            try {
                await vscode.commands.executeCommand('vscode.changes', `Review: ${review ? (0, types_1.formatReviewLabel)(review) : 'changed files'}`, resources);
            }
            catch (error) {
                vscode.window.showErrorMessage(`Multi-diff editor failed: ${(0, guards_1.errorMessage)(error)}`);
            }
        });
        register('localPrReview.refreshPrs', () => {
            reviewsProvider.refresh();
        });
        register('localPrReview.refreshComments', () => {
            session.reloadCommentsFromDisk();
        });
        register('localPrReview.suggestChange', async (reply) => {
            try {
                const range = reply.thread.range;
                if (!range) {
                    vscode.window.showWarningMessage('Select a line range in the diff to suggest a change.');
                    return;
                }
                const filePath = (0, commentCommands_1.commentFilePath)(reply.thread.uri);
                const pendingReviewId = reply.thread.comments.length === 0
                    ? commentController.captureNewThreadReviewId(reply.thread.uri, filePath)
                    : undefined;
                const document = (0, editor_1.findOpenDocument)(reply.thread.uri)
                    ?? await vscode.workspace.openTextDocument(reply.thread.uri);
                if (document.uri.toString() !== reply.thread.uri.toString()) {
                    throw new Error('The review document changed while the suggestion was opening');
                }
                const normalized = new vscode.Range(range.start.line, 0, range.end.line, document.lineAt(range.end.line).text.length);
                const body = await suggestChangePanel_1.SuggestChangePanel.show(extensionUri, document.getText(normalized), filePath);
                if (body === undefined) {
                    if (reply.thread.comments.length === 0) {
                        reply.thread.dispose();
                    }
                    return;
                }
                if (reply.thread.comments.length === 0) {
                    await commentController.createThread(reply.thread.uri, range, body, filePath, reply.thread, pendingReviewId, document);
                }
                else {
                    commentController.addReply(reply.thread, body);
                }
                session.refreshCommentUi();
            }
            catch (error) {
                vscode.window.showErrorMessage(`Failed to add suggestion: ${(0, guards_1.errorMessage)(error)}`);
            }
        });
        register('localPrReview.deleteCommentsFile', async (item) => {
            const reviewId = typeof item === 'string' ? item : item.reviewId;
            const review = reviewRegistry.getReviewById(reviewId);
            if (!review) {
                return;
            }
            const answer = await vscode.window.showWarningMessage(`Delete all comments for "${(0, types_1.formatReviewLabel)(review)}"?`, { modal: true }, 'Delete');
            if (answer !== 'Delete') {
                return;
            }
            const generation = transitionCoordinator.beginTransition();
            try {
                storageService.deleteCommentsForReview(reviewId);
            }
            catch (error) {
                session.settleTransition(generation);
                vscode.window.showErrorMessage(`Could not delete comments: ${(0, guards_1.errorMessage)(error)}`);
                return;
            }
            if (reviewRegistry.getActiveReview()?.id === reviewId) {
                await session.transitionToReview(review, {
                    ensureCommentsFile: false,
                }, generation);
            }
            else {
                reviewCommentsProvider.refresh();
                session.settleTransition(generation);
            }
        });
    });
}
