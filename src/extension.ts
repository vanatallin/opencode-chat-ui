import * as vscode from 'vscode';
import { OpenCodeChatViewProvider } from './chatViewProvider';
import { savePassword } from './settings';

export function activate(context: vscode.ExtensionContext) {
    const provider = new OpenCodeChatViewProvider(context.extensionUri, context.secrets);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('opencode-chat-view', provider, {
            webviewOptions: { retainContextWhenHidden: true }
        }),
        vscode.commands.registerCommand('opencode-chat-ui.openChat', () => {
            return vscode.commands.executeCommand('opencode-chat-view.focus');
        }),
        vscode.commands.registerCommand('opencode-chat-ui.newChat', () => {
            provider.newChat();
            return vscode.commands.executeCommand('opencode-chat-view.focus');
        }),
        vscode.commands.registerCommand('opencode-chat-ui.setServerPassword', async () => {
            const password = await vscode.window.showInputBox({
                title: 'OpenCode server password',
                prompt: 'The password printed by "opencode serve". Leave empty to remove the saved password.',
                password: true,
                ignoreFocusOut: true
            });
            if (password === undefined) {
                return;
            }
            const warning = await savePassword(context.secrets, password);
            if (warning) {
                vscode.window.showWarningMessage(warning);
            } else {
                vscode.window.showInformationMessage(
                    password === '' ? 'Saved password removed.' : 'Password saved. Click reload in the chat to reconnect.'
                );
            }
        }),
        // Register command to open the chat view
        vscode.commands.registerCommand('opencode-chat-ui.startChat', () => {
            return vscode.commands.executeCommand('opencode-chat-view.focus');
        })
    );
}

export function deactivate() {}
