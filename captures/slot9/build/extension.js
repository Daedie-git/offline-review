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
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("path"));
const authorIdentity_1 = require("./authorIdentity");
const commentCommands_1 = require("./commands/commentCommands");
const reviewCommands_1 = require("./commands/reviewCommands");
const workspaceCommentViewCommands_1 = require("./commands/workspaceCommentViewCommands");
const reviewAnchorResolver_1 = require("./comments/reviewAnchorResolver");
const commentController_1 = require("./comments/commentController");
const fileDecorationProvider_1 = require("./decorations/fileDecorationProvider");
const gitFileContentProvider_1 = require("./git/gitFileContentProvider");
const gitService_1 = require("./git/gitService");
const virtualDocLanguageFeatures_1 = require("./language/virtualDocLanguageFeatures");
const reviewRegistry_1 = require("./services/reviewRegistry");
const reviewCommentsWatcherCoordinator_1 = require("./services/reviewCommentsWatcherCoordinator");
const reviewTransitionCoordinator_1 = require("./services/reviewTransitionCoordinator");
const reviewSession_1 = require("./session/reviewSession");
const types_1 = require("./types");
const storageService_1 = require("./storage/storageService");
const localReviewTool_1 = require("./tools/localReviewTool");
const guards_1 = require("./util/guards");
const branchSelectorWebviewProvider_1 = require("./views/branchSelectorWebviewProvider");
const changedFilesProvider_1 = require("./views/changedFilesProvider");
const reviewCommentsProvider_1 = require("./views/reviewCommentsProvider");
const reviewsProvider_1 = require("./views/reviewsProvider");
const controller_1 = require("./workspaceComments/controller");
const pathResolver_1 = require("./workspaceComments/pathResolver");
const provider_1 = require("./workspaceComments/provider");
const storage_1 = require("./workspaceComments/storage");
const tool_1 = require("./workspaceComments/tool");
const wiring_1 = require("./workspaceComments/wiring");
/**
 * Composition root: build the services and views, connect events to the
 * review session, and register commands. Behaviour lives in the modules.
 */
async function activate(context) {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
        vscode.window.showInformationMessage('Offline Review: Open a Git repository folder to use this extension.');
        return;
    }
    const gitService = new gitService_1.GitService(workspaceRoot);
    context.subscriptions.push(gitService);
    const reviewRegistry = new reviewRegistry_1.ReviewRegistry(gitService, workspaceRoot);
    const storageService = new storageService_1.StorageService(reviewRegistry);
    const transitionCoordinator = new reviewTransitionCoordinator_1.ReviewTransitionCoordinator(storageService);
    const reviewAnchorResolver = new reviewAnchorResolver_1.ReviewAnchorResolver(gitService, storageService);
    const workspacePathResolver = new pathResolver_1.WorkspacePathResolver(workspaceRoot);
    const workspaceCommentStorage = new storage_1.WorkspaceCommentStorage(workspaceRoot, workspacePathResolver);
    const authorIdentity = new authorIdentity_1.AuthorIdentity();
    const workspaceCommentController = new controller_1.WorkspaceCommentController(workspaceCommentStorage, workspacePathResolver, authorIdentity);
    const workspaceCommentsProvider = new provider_1.WorkspaceCommentsProvider(workspaceCommentStorage, workspacePathResolver);
    const workspaceCommentRefresher = new wiring_1.WorkspaceCommentRefresher(workspacePathResolver, workspaceCommentController, workspaceCommentsProvider);
    const workspaceCommentOpener = new wiring_1.WorkspaceCommentOpener(workspaceCommentStorage, workspacePathResolver);
    const gitFileContentProvider = new gitFileContentProvider_1.GitFileContentProvider(gitService);
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('git-local-review', gitFileContentProvider));
    (0, virtualDocLanguageFeatures_1.registerVirtualDocLanguageFeatures)(context, gitService);
    const branchSelectorProvider = new branchSelectorWebviewProvider_1.BranchSelectorWebviewProvider(context.extensionUri, gitService, reviewRegistry);
    const changedFilesProvider = new changedFilesProvider_1.ChangedFilesProvider(gitService, storageService, reviewRegistry, reviewAnchorResolver);
    const reviewsProvider = new reviewsProvider_1.ReviewsProvider(reviewRegistry);
    const reviewCommentsProvider = new reviewCommentsProvider_1.ReviewCommentsProvider(storageService);
    const commentController = new commentController_1.ReviewCommentController(storageService, reviewAnchorResolver, authorIdentity);
    const fileDecorationProvider = new fileDecorationProvider_1.ReviewFileDecorationProvider(storageService, gitService, reviewAnchorResolver);
    context.subscriptions.push(vscode.window.registerFileDecorationProvider(fileDecorationProvider));
    try {
        workspaceCommentRefresher.refresh();
    }
    catch (error) {
        vscode.window.showErrorMessage(`Workspace code comments could not be loaded: ${(0, guards_1.errorMessage)(error)}`);
    }
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor && workspacePathResolver.resolveUri(editor.document.uri)) {
            workspaceCommentController.refreshCommentingRanges();
        }
    }));
    try {
        const localReviewTool = new localReviewTool_1.LocalReviewTool(gitService, reviewRegistry, storageService, reviewAnchorResolver);
        context.subscriptions.push(vscode.lm.registerTool('localPrReview_getComments', localReviewTool));
    }
    catch {
        // The Language Model API is optional.
    }
    try {
        context.subscriptions.push(vscode.lm.registerTool('localPrReview_getCodeComments', new tool_1.WorkspaceCommentsTool(workspaceCommentStorage, workspacePathResolver)));
    }
    catch {
        // Register independently so one optional tool cannot disable the other.
    }
    const changedFilesTreeView = vscode.window.createTreeView('localPrReview.changedFiles', {
        treeDataProvider: changedFilesProvider,
        manageCheckboxStateManually: true,
        showCollapseAll: true,
    });
    context.subscriptions.push(changedFilesTreeView.onDidChangeCheckboxState(event => {
        for (const [item, state] of event.items) {
            if (item instanceof changedFilesProvider_1.FileChangeItem) {
                changedFilesProvider.setFileReviewed(item.fileChange.filePath, state === vscode.TreeItemCheckboxState.Checked);
            }
        }
    }), changedFilesTreeView, changedFilesTreeView.onDidChangeVisibility(event => {
        if (event.visible) {
            changedFilesProvider.fireChange();
        }
    }), vscode.window.createTreeView('localPrReview.localPrs', {
        treeDataProvider: reviewsProvider,
    }), vscode.window.createTreeView('localPrReview.localComments', {
        treeDataProvider: reviewCommentsProvider,
    }), vscode.window.createTreeView('localPrReview.codeComments', {
        treeDataProvider: workspaceCommentsProvider,
    }));
    const initialized = await gitService.initialize();
    if (!initialized) {
        vscode.window.showInformationMessage('Offline Review: No Git repository found. Open a folder with a Git repository.');
    }
    const session = new reviewSession_1.ReviewSession({
        gitService,
        reviewRegistry,
        storageService,
        transitionCoordinator,
        reviewAnchorResolver,
        changedFilesProvider,
        commentController,
        branchSelectorProvider,
        reviewsProvider,
        reviewCommentsProvider,
        fileDecorationProvider,
        gitFileContentProvider,
    });
    context.subscriptions.push(session, 
    // Before restore, so Git activity during the restore is not missed: a
    // checkout re-opens the mode for the new branch (superseding the
    // restore), and fetch / HEAD checks wait until the restore settles.
    gitService.onDidChangeRepositoryState(() => session.handleRepositoryStateChanged()), gitService.onDidChangeCheckout(change => session.handleCheckoutChanged(change)), gitService.onDidChangeHead(() => {
        void session.handleHeadChanged();
    }));
    if (initialized) {
        await session.restore();
    }
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
        // Workspace comments are independent of review state and refresh on
        // every authorized source save, even when no review is active.
        try {
            workspaceCommentRefresher.refreshAuthorizedSave(document);
        }
        catch (error) {
            vscode.window.showErrorMessage(`Workspace code comments could not be reloaded: ${(0, guards_1.errorMessage)(error)}`);
        }
        session.handleDocumentSaved(document);
    }), gitService.onDidChangeWorktreeSelection(() => {
        void session.handleWorktreeSelectionChanged();
    }), gitService.onDidOpenRepositoryLate(() => {
        void session.restoreLate();
    }), branchSelectorProvider.onDidSelectBranches(() => {
        void session.handleBaseSelected();
    }), changedFilesProvider.onDidChangeTreeData(() => {
        changedFilesTreeView.message = changedFilesMessage();
    }));
    // The tree is empty without a comparison; say why instead of showing nothing.
    function changedFilesMessage() {
        if (changedFilesProvider.getDiffPlan()) {
            return undefined;
        }
        const active = reviewRegistry.getActiveReview();
        return active
            ? `Could not load "${(0, types_1.formatReviewLabel)(active)}". Use Refresh to retry.`
            : 'No review is open. Choose Uncommitted or Active branch in Branch Selector.';
    }
    changedFilesTreeView.message = changedFilesMessage();
    const commentsWatcherCoordinator = new reviewCommentsWatcherCoordinator_1.ReviewCommentsWatcherCoordinator(storageService, reviewId => session.markCommentsStale(reviewId));
    const onCommentsFileChanged = (uri) => {
        commentsWatcherCoordinator.notify(path.basename(path.dirname(uri.fsPath)), uri.fsPath);
    };
    const watcherPatterns = [
        '.vscode/offline-reviews/reviews/*/comments.json',
    ];
    for (const pattern of watcherPatterns) {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspaceRoot, pattern));
        context.subscriptions.push(watcher, watcher.onDidChange(onCommentsFileChanged), watcher.onDidCreate(onCommentsFileChanged), watcher.onDidDelete(onCommentsFileChanged));
    }
    context.subscriptions.push(commentsWatcherCoordinator);
    const reloadWorkspaceComments = () => {
        try {
            workspaceCommentRefresher.refresh();
        }
        catch (error) {
            vscode.window.showErrorMessage(`Workspace code comments could not be reloaded: ${(0, guards_1.errorMessage)(error)}`);
        }
    };
    const workspaceCommentsWatcherCoordinator = new wiring_1.WorkspaceCommentsWatcherCoordinator(workspaceCommentStorage, reloadWorkspaceComments);
    const onWorkspaceCommentsChanged = (uri) => {
        workspaceCommentsWatcherCoordinator.notify(uri.fsPath);
    };
    const workspaceCommentsWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspaceRoot, '.vscode/offline-reviews/workspace-comments.json'));
    context.subscriptions.push(workspaceCommentsWatcher, workspaceCommentsWatcher.onDidChange(onWorkspaceCommentsChanged), workspaceCommentsWatcher.onDidCreate(onWorkspaceCommentsChanged), workspaceCommentsWatcher.onDidDelete(onWorkspaceCommentsChanged), workspaceCommentsWatcherCoordinator);
    context.subscriptions.push(...(0, reviewCommands_1.registerReviewCommands)({
        extensionUri: context.extensionUri,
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
    }));
    context.subscriptions.push(...(0, commentCommands_1.registerCommentCommands)({
        commandIds: {
            add: 'localPrReview.addComment',
            reply: 'localPrReview.replyComment',
            save: 'localPrReview.saveComment',
            cancel: 'localPrReview.cancelComment',
            resolve: 'localPrReview.resolveThread',
            unresolve: 'localPrReview.unresolveThread',
            edit: 'localPrReview.editComment',
            delete: 'localPrReview.deleteComment',
        },
        controller: commentController,
        createThread: reply => (0, commentCommands_1.createReviewThread)(commentController, reply),
        deletePrompt: 'Delete this comment?',
        onDidChange: () => session.refreshCommentUi(),
        onFailure: (operation, error) => {
            vscode.window.showErrorMessage(`Failed to ${operation} comment: ${(0, guards_1.errorMessage)(error)}`);
        },
    }));
    const reportWorkspaceCommentFailure = (operation, error) => {
        vscode.window.showErrorMessage(`Failed to ${operation} workspace code comment: ${(0, guards_1.errorMessage)(error)}`);
        reloadWorkspaceComments();
    };
    context.subscriptions.push(...(0, commentCommands_1.registerCommentCommands)({
        commandIds: {
            add: 'localPrReview.addCodeComment',
            reply: 'localPrReview.replyCodeComment',
            save: 'localPrReview.saveCodeComment',
            cancel: 'localPrReview.cancelCodeComment',
            resolve: 'localPrReview.resolveCodeComment',
            unresolve: 'localPrReview.unresolveCodeComment',
            edit: 'localPrReview.editCodeComment',
            delete: 'localPrReview.deleteCodeComment',
        },
        controller: workspaceCommentController,
        createThread: reply => (0, commentCommands_1.addOrReplyWorkspaceComment)(workspaceCommentController, reply),
        deletePrompt: 'Delete this workspace code comment?',
        onDidChange: () => workspaceCommentsProvider.refresh(),
        onFailure: reportWorkspaceCommentFailure,
    }));
    context.subscriptions.push(...(0, workspaceCommentViewCommands_1.registerWorkspaceCommentViewCommands)({
        workspaceCommentStorage,
        workspaceCommentOpener,
        reloadWorkspaceComments,
        reportWorkspaceCommentFailure,
    }));
    context.subscriptions.push(branchSelectorProvider, changedFilesProvider, reviewsProvider, reviewCommentsProvider, commentController, workspaceCommentsProvider, workspaceCommentController, gitFileContentProvider, fileDecorationProvider, { dispose: () => reviewRegistry.dispose() });
    // Activation can finish after Cursor has already cached an empty result for
    // the restored editor. Republish once after all asynchronous setup is done.
    workspaceCommentController.refreshCommentingRanges();
    changedFilesProvider.fireChange();
    // Do not expose mode buttons until their commands and startup state are ready.
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(branchSelectorWebviewProvider_1.BranchSelectorWebviewProvider.viewType, branchSelectorProvider));
}
function deactivate() { }
