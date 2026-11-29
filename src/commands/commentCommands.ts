import * as vscode from 'vscode';
import type { ReviewCommentController } from '../comments/commentController';
import type { WorkspaceCommentController } from '../workspaceComments/controller';
import { commentBodyText, findOpenDocument } from '../util/editor';

export { commentBodyText };

/** A comment as the host passes it to comment-menu commands. */
export type HostComment = vscode.Comment & {
    thread?: vscode.CommentThread;
    parent?: vscode.CommentThread;
};

/** Thread operations both comment controllers provide. */
export interface CommentThreadActions {
    addReply(thread: vscode.CommentThread, body: string): void;
    resolveThread(thread: vscode.CommentThread): void;
    unresolveThread(thread: vscode.CommentThread): void;
    saveEditedComment(thread: vscode.CommentThread, comment: vscode.Comment, body: string): void;
    discardCommentEdits(thread: vscode.CommentThread): void;
    deleteComment(thread: vscode.CommentThread, comment: vscode.Comment): void;
    findThreadForComment(comment: vscode.Comment): vscode.CommentThread | undefined;
}

export interface CommentCommandSpec {
    readonly commandIds: {
        readonly add: string;
        readonly reply: string;
        readonly save: string;
        readonly cancel: string;
        readonly resolve: string;
        readonly unresolve: string;
        readonly edit: string;
        readonly delete: string;
    };
    readonly controller: CommentThreadActions;
    /** Persist the first comment of an empty draft thread. */
    createThread(reply: vscode.CommentReply): Promise<void>;
    readonly deletePrompt: string;
    /** Refresh views after a successful mutation. */
    onDidChange(): void;
    /** Report a failed operation; `operation` is a verb phrase such as "reply to". */
    onFailure(operation: string, error: unknown): void;
}

const STALE_COMMENT = 'The comment is stale or no longer available';

/** Register the add/reply/save/cancel/resolve/unresolve/edit/delete commands. */
export function registerCommentCommands(spec: CommentCommandSpec): vscode.Disposable[] {
    const { commandIds: ids, controller } = spec;
    const resolveThread = (comment: HostComment): vscode.CommentThread | undefined =>
        comment.thread ?? comment.parent ?? controller.findThreadForComment(comment);
    const mutate = (operation: string, action: () => void): void => {
        try {
            action();
            spec.onDidChange();
        } catch (error: unknown) {
            spec.onFailure(operation, error);
        }
    };
    const addOrReply = async (operation: string, reply: vscode.CommentReply): Promise<void> => {
        try {
            if (reply.thread.comments.length === 0) {
                await spec.createThread(reply);
            } else {
                controller.addReply(reply.thread, reply.text ?? '');
            }
            spec.onDidChange();
        } catch (error: unknown) {
            spec.onFailure(operation, error);
        }
    };

    return [
        vscode.commands.registerCommand(ids.add,
            (reply: vscode.CommentReply) => addOrReply('add', reply)),
        vscode.commands.registerCommand(ids.reply,
            (reply: vscode.CommentReply) => addOrReply('reply to', reply)),
        // comments/comment/context: the host passes the Comment and has already
        // written the editor text into comment.body.
        vscode.commands.registerCommand(ids.save, (comment: HostComment) => {
            mutate('save', () => {
                const thread = resolveThread(comment);
                if (!thread) {
                    throw new Error(STALE_COMMENT);
                }
                controller.saveEditedComment(thread, comment, commentBodyText(comment));
            });
        }),
        // An empty draft's cancel receives the CommentReply; an in-place edit's
        // cancel receives the Comment, whose body may hold the discarded draft.
        vscode.commands.registerCommand(ids.cancel, (arg: vscode.CommentReply | HostComment) => {
            if (isCommentReply(arg)) {
                if (arg.thread.comments.length === 0) {
                    arg.thread.dispose();
                }
                return;
            }
            const thread = resolveThread(arg);
            if (thread) {
                controller.discardCommentEdits(thread);
            }
        }),
        vscode.commands.registerCommand(ids.resolve, (thread: vscode.CommentThread) => {
            mutate('resolve', () => controller.resolveThread(thread));
        }),
        vscode.commands.registerCommand(ids.unresolve, (thread: vscode.CommentThread) => {
            mutate('unresolve', () => controller.unresolveThread(thread));
        }),
        vscode.commands.registerCommand(ids.edit, (comment: HostComment) => {
            const thread = resolveThread(comment);
            if (!thread) {
                spec.onFailure('edit', new Error(STALE_COMMENT));
                return;
            }
            for (const candidate of thread.comments) {
                // Keep the rendered comment objects: controllers map them to
                // persisted IDs by identity.
                candidate.mode = candidate === comment
                    ? vscode.CommentMode.Editing
                    : vscode.CommentMode.Preview;
            }
            thread.comments = [...thread.comments];
        }),
        vscode.commands.registerCommand(ids.delete, async (comment: HostComment) => {
            const thread = resolveThread(comment);
            if (!thread) {
                spec.onFailure('delete', new Error(STALE_COMMENT));
                return;
            }
            const answer = await vscode.window.showWarningMessage(
                spec.deletePrompt,
                { modal: true },
                'Delete'
            );
            if (answer === 'Delete') {
                mutate('delete', () => controller.deleteComment(thread, comment));
            }
        }),
    ];
}

/** Create the first comment of a review (diff) thread. */
export async function createReviewThread(
    controller: ReviewCommentController,
    reply: vscode.CommentReply
): Promise<void> {
    const filePath = commentFilePath(reply.thread.uri);
    if (!filePath) {
        throw new Error('Could not resolve the comment file path');
    }
    await controller.createThread(
        reply.thread.uri,
        reply.thread.range ?? new vscode.Range(0, 0, 0, 0),
        reply.text ?? '',
        filePath,
        reply.thread
    );
}

/** Add a workspace comment: a reply, or the first comment of a draft thread. */
export async function addOrReplyWorkspaceComment(
    controller: WorkspaceCommentController,
    reply: vscode.CommentReply
): Promise<void> {
    if (reply.thread.comments.length > 0) {
        controller.addReply(reply.thread, reply.text ?? '');
        return;
    }
    const expectedUri = reply.thread.uri.toString();
    const document = findOpenDocument(reply.thread.uri)
        ?? await vscode.workspace.openTextDocument(reply.thread.uri);
    if (document.uri.toString() !== expectedUri) {
        throw new Error('The workspace comment document changed while it was opening');
    }
    controller.createThread(
        document,
        reply.thread.range ?? new vscode.Range(0, 0, 0, 0),
        reply.text ?? '',
        reply.thread
    );
}

/** True when the command arg is the thread reply box, not an in-place edit. */
export function isCommentReply(arg: unknown): arg is vscode.CommentReply {
    return Boolean(
        arg
        && typeof arg === 'object'
        && 'text' in arg
        && 'thread' in arg
        && !('mode' in arg)
    );
}

/** Workspace-relative path for file URIs; the virtual path for review documents. */
export function commentFilePath(uri: vscode.Uri): string {
    if (uri.scheme === 'file') {
        return vscode.workspace.asRelativePath(uri, false);
    }
    return uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
}
