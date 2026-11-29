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
exports.commentBodyText = void 0;
exports.registerCommentCommands = registerCommentCommands;
exports.createReviewThread = createReviewThread;
exports.addOrReplyWorkspaceComment = addOrReplyWorkspaceComment;
exports.isCommentReply = isCommentReply;
exports.commentFilePath = commentFilePath;
const vscode = __importStar(require("vscode"));
const registerAll_1 = require("./registerAll");
const editor_1 = require("../util/editor");
Object.defineProperty(exports, "commentBodyText", { enumerable: true, get: function () { return editor_1.commentBodyText; } });
const STALE_COMMENT = 'The comment is stale or no longer available';
/** Register the add/reply/save/cancel/resolve/unresolve/edit/delete commands. */
function registerCommentCommands(spec) {
    const { commandIds: ids, controller } = spec;
    const resolveThread = (comment) => comment.thread ?? comment.parent ?? controller.findThreadForComment(comment);
    const mutate = (operation, action) => {
        try {
            action();
            spec.onDidChange();
        }
        catch (error) {
            spec.onFailure(operation, error);
        }
    };
    const addOrReply = async (operation, reply) => {
        try {
            if (reply.thread.comments.length === 0) {
                await spec.createThread(reply);
            }
            else {
                controller.addReply(reply.thread, reply.text ?? '');
            }
            spec.onDidChange();
        }
        catch (error) {
            spec.onFailure(operation, error);
        }
    };
    return (0, registerAll_1.registerAll)(register => {
        register(ids.add, (reply) => addOrReply('add', reply));
        register(ids.reply, (reply) => addOrReply('reply to', reply));
        // comments/comment/context: the host passes the Comment and has already
        // written the editor text into comment.body.
        register(ids.save, (comment) => {
            mutate('save', () => {
                const thread = resolveThread(comment);
                if (!thread) {
                    throw new Error(STALE_COMMENT);
                }
                controller.saveEditedComment(thread, comment, (0, editor_1.commentBodyText)(comment));
            });
        });
        // An empty draft's cancel receives the CommentReply; an in-place edit's
        // cancel receives the Comment, whose body may hold the discarded draft.
        register(ids.cancel, (arg) => {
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
        });
        register(ids.resolve, (thread) => {
            mutate('resolve', () => controller.resolveThread(thread));
        });
        register(ids.unresolve, (thread) => {
            mutate('unresolve', () => controller.unresolveThread(thread));
        });
        register(ids.edit, (comment) => {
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
        });
        register(ids.delete, async (comment) => {
            const thread = resolveThread(comment);
            if (!thread) {
                spec.onFailure('delete', new Error(STALE_COMMENT));
                return;
            }
            const answer = await vscode.window.showWarningMessage(spec.deletePrompt, { modal: true }, 'Delete');
            if (answer === 'Delete') {
                mutate('delete', () => controller.deleteComment(thread, comment));
            }
        });
    });
}
/** Create the first comment of a review (diff) thread. */
async function createReviewThread(controller, reply) {
    const filePath = commentFilePath(reply.thread.uri);
    if (!filePath) {
        throw new Error('Could not resolve the comment file path');
    }
    await controller.createThread(reply.thread.uri, reply.thread.range ?? new vscode.Range(0, 0, 0, 0), reply.text ?? '', filePath, reply.thread);
}
/** Add a workspace comment: a reply, or the first comment of a draft thread. */
async function addOrReplyWorkspaceComment(controller, reply) {
    if (reply.thread.comments.length > 0) {
        controller.addReply(reply.thread, reply.text ?? '');
        return;
    }
    const expectedUri = reply.thread.uri.toString();
    const document = (0, editor_1.findOpenDocument)(reply.thread.uri)
        ?? await vscode.workspace.openTextDocument(reply.thread.uri);
    if (document.uri.toString() !== expectedUri) {
        throw new Error('The workspace comment document changed while it was opening');
    }
    controller.createThread(document, reply.thread.range ?? new vscode.Range(0, 0, 0, 0), reply.text ?? '', reply.thread);
}
/** True when the command arg is the thread reply box, not an in-place edit. */
function isCommentReply(arg) {
    return Boolean(arg
        && typeof arg === 'object'
        && 'text' in arg
        && 'thread' in arg
        && !('mode' in arg));
}
/** Workspace-relative path for file URIs; the virtual path for review documents. */
function commentFilePath(uri) {
    if (uri.scheme === 'file') {
        return vscode.workspace.asRelativePath(uri, false);
    }
    return uri.path.startsWith('/') ? uri.path.slice(1) : uri.path;
}
