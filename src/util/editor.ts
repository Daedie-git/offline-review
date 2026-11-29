import * as vscode from 'vscode';

export function findOpenDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    const target = uri.toString();
    return vscode.workspace.textDocuments.find(document =>
        document.uri.toString() === target
    );
}

export function commentBodyText(comment: vscode.Comment): string {
    return typeof comment.body === 'string' ? comment.body : comment.body.value;
}
