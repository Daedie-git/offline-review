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
exports.registerWorkspaceCommentViewCommands = registerWorkspaceCommentViewCommands;
const vscode = __importStar(require("vscode"));
const registerAll_1 = require("./registerAll");
/** Refresh, clear and open commands of the Code Comments view. */
function registerWorkspaceCommentViewCommands({ workspaceCommentStorage, workspaceCommentOpener, reloadWorkspaceComments, reportWorkspaceCommentFailure, }) {
    return (0, registerAll_1.registerAll)(register => {
        register('localPrReview.refreshCodeComments', () => {
            reloadWorkspaceComments();
        });
        register('localPrReview.clearCodeComments', async () => {
            try {
                if (workspaceCommentStorage.load().threads.length === 0) {
                    vscode.window.showInformationMessage('No workspace code comments to clear.');
                    return;
                }
                const answer = await vscode.window.showWarningMessage('Clear all workspace code comments? Review comments are not affected.', { modal: true }, 'Clear');
                if (answer === 'Clear') {
                    workspaceCommentStorage.clear();
                    reloadWorkspaceComments();
                }
            }
            catch (error) {
                reportWorkspaceCommentFailure('clear', error);
            }
        });
        register('localPrReview.openCodeComment', async (item) => {
            try {
                const opened = await workspaceCommentOpener.open(item.report.id, item.report.filePath);
                const editor = await vscode.window.showTextDocument(opened.document);
                if (opened.report.anchorStatus === 'reanchored') {
                    vscode.window.showInformationMessage(`Workspace code comment reanchored from lines ${opened.report.startLine + 1}-${opened.report.endLine + 1} `
                        + `to ${opened.range.start.line + 1}-${opened.range.end.line + 1}.`);
                }
                editor.selection = new vscode.Selection(opened.range.start, opened.range.end);
                editor.revealRange(opened.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            }
            catch (error) {
                reportWorkspaceCommentFailure('open', error);
            }
        });
    });
}
