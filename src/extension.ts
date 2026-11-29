import * as vscode from 'vscode';
import * as path from 'path';
import { AuthorIdentity } from './authorIdentity';
import {
    addOrReplyWorkspaceComment,
    createReviewThread,
    registerCommentCommands,
} from './commands/commentCommands';
import { registerReviewCommands } from './commands/reviewCommands';
import { registerStorageLockReset } from './commands/storageLockCommands';
import { registerWorkspaceCommentViewCommands } from './commands/workspaceCommentViewCommands';
import { ReviewAnchorResolver } from './comments/reviewAnchorResolver';
import { ReviewCommentController } from './comments/commentController';
import { ReviewFileDecorationProvider } from './decorations/fileDecorationProvider';
import { GitFileContentProvider } from './git/gitFileContentProvider';
import { GitService } from './git/gitService';
import { registerVirtualDocLanguageFeatures } from './language/virtualDocLanguageFeatures';
import { ReviewRegistry } from './services/reviewRegistry';
import { ReviewCommentsWatcherCoordinator } from './services/reviewCommentsWatcherCoordinator';
import { ReviewTransitionCoordinator } from './services/reviewTransitionCoordinator';
import { ReviewSession } from './session/reviewSession';
import { formatReviewLabel } from './types';
import { StorageService } from './storage/storageService';
import { LocalReviewTool } from './tools/localReviewTool';
import { errorMessage } from './util/guards';
import { onLegacyFileLock } from './util/fileLock';
import { BranchSelectorWebviewProvider } from './views/branchSelectorWebviewProvider';
import { ChangedFilesProvider, FileChangeItem } from './views/changedFilesProvider';
import { ReviewCommentsProvider } from './views/reviewCommentsProvider';
import { ReviewsProvider } from './views/reviewsProvider';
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
    context.subscriptions.push(
        gitService,
        registerStorageLockReset(workspaceRoot),
        new vscode.Disposable(onLegacyFileLock(() => {
            void vscode.window.showWarningMessage('An old storage lock was found. All windows must run the same Offline Review version.');
        }))
    );
    const reviewRegistry = new ReviewRegistry(gitService, workspaceRoot);
    const storageService = new StorageService(reviewRegistry);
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

    const changedFilesProvider = new ChangedFilesProvider(
        gitService,
        storageService,
        reviewRegistry,
        reviewAnchorResolver
    );
    const branchSelectorProvider = new BranchSelectorWebviewProvider(
        context.extensionUri,
        gitService,
        reviewRegistry,
        () => changedFilesProvider.getDiffPlan()
    );
    const reviewsProvider = new ReviewsProvider(reviewRegistry);
    const reviewCommentsProvider = new ReviewCommentsProvider(storageService);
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
            reviewRegistry,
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
                    changedFilesProvider.setFileItemReviewed(item, state === vscode.TreeItemCheckboxState.Checked);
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
            treeDataProvider: reviewsProvider,
        }),
        vscode.window.createTreeView('localPrReview.localComments', {
            treeDataProvider: reviewCommentsProvider,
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
    context.subscriptions.push(
        session,
        reviewAnchorResolver,
        reviewAnchorResolver.onDidChangeProjection(() => {
            const plan = changedFilesProvider.getDiffPlan();
            if (!plan) return;
            commentController.reconcileProjections(plan);
            session.refreshCommentUi();
        }),
        vscode.workspace.onDidOpenTextDocument(document => reviewAnchorResolver.reconcileDocument(document)),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (contentChanges.length) reviewAnchorResolver.reconcileDocument(document);
        }),
        vscode.workspace.onDidCloseTextDocument(document => reviewAnchorResolver.reconcileDocument(document, true)),
        // Before restore, so Git activity during the restore is not missed: a
        // checkout re-opens the mode for the new branch (superseding the
        // restore), and fetch / HEAD checks wait until the restore settles.
        gitService.onDidChangeRepositoryState(() => {
            session.handleRepositoryStateChanged();
            branchSelectorProvider.refreshIfUnavailable();
        }),
        gitService.onDidChangeCheckout(change => session.handleCheckoutChanged(change)),
        gitService.onDidChangeHead(() => {
            void session.handleHeadChanged();
        })
    );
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
        gitService.onDidOpenRepositoryLate(() => {
            branchSelectorProvider.refreshIfUnavailable();
            void session.restoreLate();
        }),
        branchSelectorProvider.onDidSelectBranches(({ base }) => {
            void session.handleBaseSelected(base);
        }),
        changedFilesProvider.onDidChangeTreeData(() => {
            changedFilesTreeView.message = changedFilesMessage();
        })
    );
    // The tree is empty without a comparison; say why instead of showing nothing.
    function changedFilesMessage(): string | undefined {
        if (changedFilesProvider.getDiffPlan()) {
            return undefined;
        }
        const active = reviewRegistry.getActiveReview();
        return active
            ? `Could not load "${formatReviewLabel(active)}". Use Refresh to retry.`
            : 'No review is open. Choose Uncommitted or Active branch in Branch Selector.';
    }
    changedFilesTreeView.message = changedFilesMessage();

    const commentsWatcherCoordinator = new ReviewCommentsWatcherCoordinator(
        storageService,
        reviewId => session.markCommentsStale(reviewId)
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
        reviewRegistry,
        storageService,
        changedFilesProvider,
        changedFilesTreeView,
        commentController,
        branchSelectorProvider,
        reviewsProvider,
        reviewCommentsProvider,
        fileDecorationProvider,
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
        reviewsProvider,
        reviewCommentsProvider,
        commentController,
        workspaceCommentsProvider,
        workspaceCommentController,
        gitFileContentProvider,
        fileDecorationProvider,
        { dispose: () => reviewRegistry.dispose() }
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
