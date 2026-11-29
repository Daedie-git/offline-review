import * as vscode from 'vscode';
import * as path from 'path';
import { AuthorIdentity } from './authorIdentity';
import {
    addOrReplyWorkspaceComment,
    createReviewThread,
    registerCommentCommands,
} from './commands/commentCommands';
import { registerReviewCommands } from './commands/reviewCommands';
import { registerWorkspaceCommentViewCommands } from './commands/workspaceCommentViewCommands';
import { ReviewAnchorResolver } from './comments/reviewAnchorResolver';
import { ReviewCommentController } from './comments/commentController';
import { ReviewFileDecorationProvider } from './decorations/fileDecorationProvider';
import { GitFileContentProvider } from './git/gitFileContentProvider';
import { GitService } from './git/gitService';
import { registerVirtualDocLanguageFeatures } from './language/virtualDocLanguageFeatures';
import { LocalPrManager } from './services/localPrManager';
import { ReviewCommentsWatcherCoordinator } from './services/reviewCommentsWatcherCoordinator';
import { ReviewTransitionCoordinator } from './services/reviewTransitionCoordinator';
import { ReviewSession } from './session/reviewSession';
import { StorageService } from './storage/storageService';
import { LocalReviewTool } from './tools/localReviewTool';
import { errorMessage } from './util/guards';
import { BranchSelectorWebviewProvider } from './views/branchSelectorWebviewProvider';
import { ChangedFilesProvider, FileChangeItem } from './views/changedFilesProvider';
import { LocalCommentsProvider } from './views/localCommentsProvider';
import { LocalPrsProvider } from './views/localPrsProvider';
import { WorkspaceCommentController } from './workspaceComments/controller';
import { WorkspacePathResolver } from './workspaceComments/pathResolver';
import { WorkspaceCommentsProvider } from './workspaceComments/provider';
import { WorkspaceCommentStorage } from './workspaceComments/storage';
import { WorkspaceCommentsTool } from './workspaceComments/tool';
import {
    WorkspaceCommentOpener,
    WorkspaceCommentRefresher,
    WorkspaceCommentsWatcherCoordinator,
} from './workspaceComments/wiring';

/**
 * Composition root: build the services and views, connect events to the
 * review session, and register commands. Behaviour lives in the modules.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
        vscode.window.showInformationMessage(
            'Offline Review: Open a Git repository folder to use this extension.'
        );
        return;
    }

    const gitService = new GitService(workspaceRoot);
    context.subscriptions.push(gitService);
    const localPrManager = new LocalPrManager(gitService, workspaceRoot);
    const storageService = new StorageService(localPrManager);
    const transitionCoordinator = new ReviewTransitionCoordinator(storageService);
    const reviewAnchorResolver = new ReviewAnchorResolver(gitService, storageService);
    const workspacePathResolver = new WorkspacePathResolver(workspaceRoot);
    const workspaceCommentStorage = new WorkspaceCommentStorage(
        workspaceRoot,
        workspacePathResolver
    );
    const authorIdentity = new AuthorIdentity();
    const workspaceCommentController = new WorkspaceCommentController(
        workspaceCommentStorage,
        workspacePathResolver,
        authorIdentity
    );
    const workspaceCommentsProvider = new WorkspaceCommentsProvider(
        workspaceCommentStorage,
        workspacePathResolver
    );
    const workspaceCommentRefresher = new WorkspaceCommentRefresher(
        workspacePathResolver,
        workspaceCommentController,
        workspaceCommentsProvider
    );
    const workspaceCommentOpener = new WorkspaceCommentOpener(
        workspaceCommentStorage,
        workspacePathResolver
    );
    const gitFileContentProvider = new GitFileContentProvider(gitService);

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(
            'git-local-review',
            gitFileContentProvider
        )
    );
    registerVirtualDocLanguageFeatures(context, gitService);

    const branchSelectorProvider = new BranchSelectorWebviewProvider(
        context.extensionUri,
        gitService,
        localPrManager
    );
    const changedFilesProvider = new ChangedFilesProvider(
        gitService,
        storageService,
        localPrManager,
        reviewAnchorResolver
    );
    const localPrsProvider = new LocalPrsProvider(localPrManager);
    const localCommentsProvider = new LocalCommentsProvider(storageService);
    const commentController = new ReviewCommentController(
        storageService,
        reviewAnchorResolver,
        authorIdentity
    );
    const fileDecorationProvider = new ReviewFileDecorationProvider(
        storageService,
        gitService,
        reviewAnchorResolver
    );

    context.subscriptions.push(
        vscode.window.registerFileDecorationProvider(fileDecorationProvider)
    );

    try {
        workspaceCommentRefresher.refresh();
    } catch (error: unknown) {
        vscode.window.showErrorMessage(
            `Workspace code comments could not be loaded: ${errorMessage(error)}`
        );
    }

    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor && workspacePathResolver.resolveUri(editor.document.uri)) {
            workspaceCommentController.refreshCommentingRanges();
        }
    }));

    try {
        const localReviewTool = new LocalReviewTool(
            gitService,
            localPrManager,
            storageService,
            reviewAnchorResolver
        );
        context.subscriptions.push(
            vscode.lm.registerTool('localPrReview_getComments', localReviewTool)
        );
    } catch {
        // The Language Model API is optional.
    }
    try {
        context.subscriptions.push(vscode.lm.registerTool(
            'localPrReview_getCodeComments',
            new WorkspaceCommentsTool(workspaceCommentStorage, workspacePathResolver)
        ));
    } catch {
        // Register independently so one optional tool cannot disable the other.
    }

    const changedFilesTreeView = vscode.window.createTreeView(
        'localPrReview.changedFiles',
        {
            treeDataProvider: changedFilesProvider,
            manageCheckboxStateManually: true,
            showCollapseAll: true,
        }
    );
    context.subscriptions.push(
        changedFilesTreeView.onDidChangeCheckboxState(event => {
            for (const [item, state] of event.items) {
                if (item instanceof FileChangeItem) {
                    changedFilesProvider.setFileReviewed(
                        item.fileChange.filePath,
                        state === vscode.TreeItemCheckboxState.Checked
                    );
                }
            }
        }),
        changedFilesTreeView,
        changedFilesTreeView.onDidChangeVisibility(event => {
            if (event.visible) {
                changedFilesProvider.fireChange();
            }
        }),
        vscode.window.createTreeView('localPrReview.localPrs', {
            treeDataProvider: localPrsProvider,
        }),
        vscode.window.createTreeView('localPrReview.localComments', {
            treeDataProvider: localCommentsProvider,
        }),
        vscode.window.createTreeView('localPrReview.codeComments', {
            treeDataProvider: workspaceCommentsProvider,
        })
    );

    const initialized = await gitService.initialize();
    if (!initialized) {
        vscode.window.showInformationMessage(
            'Offline Review: No Git repository found. Open a folder with a Git repository.'
        );
    }

    const session = new ReviewSession({
        gitService,
        localPrManager,
        storageService,
        transitionCoordinator,
        reviewAnchorResolver,
        changedFilesProvider,
        commentController,
        branchSelectorProvider,
        localPrsProvider,
        localCommentsProvider,
        fileDecorationProvider,
        gitFileContentProvider,
    });
    context.subscriptions.push(session);
    if (initialized) {
        await session.restore();
    }

    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument(document => {
            // Workspace comments are independent of review state and refresh on
            // every authorized source save, even when no review is active.
            try {
                workspaceCommentRefresher.refreshAuthorizedSave(document);
            } catch (error: unknown) {
                vscode.window.showErrorMessage(
                    `Workspace code comments could not be reloaded: ${errorMessage(error)}`
                );
            }
            session.handleDocumentSaved(document);
        }),
        gitService.onDidChangeWorktreeSelection(() => {
            void session.handleWorktreeSelectionChanged();
        }),
        gitService.onDidChangeCheckout(change => session.handleCheckoutChanged(change)),
        gitService.onDidChangeHead(() => {
            void session.handleHeadChanged();
        })
    );

    const commentsWatcherCoordinator = new ReviewCommentsWatcherCoordinator(
        storageService,
        reviewId => session.reloadCommentsFromDisk(reviewId),
        { currentGeneration: () => transitionCoordinator.currentGeneration }
    );
    const onCommentsFileChanged = (uri: vscode.Uri): void => {
        commentsWatcherCoordinator.notify(
            path.basename(path.dirname(uri.fsPath)),
            uri.fsPath
        );
    };
    const watcherPatterns = [
        '.vscode/offline-reviews/reviews/*/comments.json',
    ];
    for (const pattern of watcherPatterns) {
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(workspaceRoot, pattern)
        );
        context.subscriptions.push(
            watcher,
            watcher.onDidChange(onCommentsFileChanged),
            watcher.onDidCreate(onCommentsFileChanged),
            watcher.onDidDelete(onCommentsFileChanged)
        );
    }
    context.subscriptions.push(commentsWatcherCoordinator);

    const reloadWorkspaceComments = (): void => {
        try {
            workspaceCommentRefresher.refresh();
        } catch (error: unknown) {
            vscode.window.showErrorMessage(
                `Workspace code comments could not be reloaded: ${errorMessage(error)}`
            );
        }
    };
    const workspaceCommentsWatcherCoordinator =
        new WorkspaceCommentsWatcherCoordinator(
            workspaceCommentStorage,
            reloadWorkspaceComments
        );
    const onWorkspaceCommentsChanged = (uri: vscode.Uri): void => {
        workspaceCommentsWatcherCoordinator.notify(uri.fsPath);
    };
    const workspaceCommentsWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(
            workspaceRoot,
            '.vscode/offline-reviews/workspace-comments.json'
        )
    );
    context.subscriptions.push(
        workspaceCommentsWatcher,
        workspaceCommentsWatcher.onDidChange(onWorkspaceCommentsChanged),
        workspaceCommentsWatcher.onDidCreate(onWorkspaceCommentsChanged),
        workspaceCommentsWatcher.onDidDelete(onWorkspaceCommentsChanged),
        workspaceCommentsWatcherCoordinator
    );

    context.subscriptions.push(...registerReviewCommands({
        extensionUri: context.extensionUri,
        session,
        gitService,
        localPrManager,
        storageService,
        transitionCoordinator,
        changedFilesProvider,
        changedFilesTreeView,
        commentController,
        branchSelectorProvider,
        localPrsProvider,
        localCommentsProvider,
        fileDecorationProvider,
        gitFileContentProvider,
    }));

    context.subscriptions.push(...registerCommentCommands({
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
        createThread: reply => createReviewThread(commentController, reply),
        deletePrompt: 'Delete this comment?',
        onDidChange: () => session.refreshCommentUi(),
        onFailure: (operation, error) => {
            vscode.window.showErrorMessage(
                `Failed to ${operation} comment: ${errorMessage(error)}`
            );
        },
    }));

    const reportWorkspaceCommentFailure = (operation: string, error: unknown): void => {
        vscode.window.showErrorMessage(
            `Failed to ${operation} workspace code comment: ${errorMessage(error)}`
        );
        reloadWorkspaceComments();
    };
    context.subscriptions.push(...registerCommentCommands({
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
        createThread: reply => addOrReplyWorkspaceComment(workspaceCommentController, reply),
        deletePrompt: 'Delete this workspace code comment?',
        onDidChange: () => workspaceCommentsProvider.refresh(),
        onFailure: reportWorkspaceCommentFailure,
    }));
    context.subscriptions.push(...registerWorkspaceCommentViewCommands({
        workspaceCommentStorage,
        workspaceCommentOpener,
        reloadWorkspaceComments,
        reportWorkspaceCommentFailure,
    }));

    context.subscriptions.push(
        branchSelectorProvider,
        changedFilesProvider,
        localPrsProvider,
        localCommentsProvider,
        commentController,
        workspaceCommentsProvider,
        workspaceCommentController,
        gitFileContentProvider,
        fileDecorationProvider,
        { dispose: () => localPrManager.dispose() }
    );

    // Activation can finish after Cursor has already cached an empty result for
    // the restored editor. Republish once after all asynchronous setup is done.
    workspaceCommentController.refreshCommentingRanges();
    changedFilesProvider.fireChange();
    // Do not expose mode buttons until their commands and startup state are ready.
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(
        BranchSelectorWebviewProvider.viewType,
        branchSelectorProvider
    ));
}


export function deactivate(): void {}
