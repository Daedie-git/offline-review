import * as vscode from 'vscode';

type CommandHandler = Parameters<typeof vscode.commands.registerCommand>[1];
export type RegisterCommand = (command: string, handler: CommandHandler) => vscode.Disposable;

/**
 * Register a group of commands all-or-nothing: if one registration throws
 * (for example a duplicate ID), the ones already registered are disposed
 * before the error propagates, so none outlives a failed activation.
 */
export function registerAll(
    registerGroup: (register: RegisterCommand) => void
): vscode.Disposable[] {
    const registered: vscode.Disposable[] = [];
    try {
        registerGroup((command, handler) => {
            const disposable = vscode.commands.registerCommand(command, handler);
            registered.push(disposable);
            return disposable;
        });
        return registered;
    } catch (error: unknown) {
        for (const disposable of registered) {
            disposable.dispose();
        }
        throw error;
    }
}
