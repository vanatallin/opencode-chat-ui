import * as vscode from 'vscode';
import { OpenCodeChatViewProvider } from './chatViewProvider';
import { manageMcpServers } from './mcp';
import { OpenCodeServer } from './server';
import { savePassword } from './settings';

export function activate(context: vscode.ExtensionContext) {
    const provider = new OpenCodeChatViewProvider(context.extensionUri, context.secrets);
    // Disposed with the extension, which also stops a server this extension started.
    const server = new OpenCodeServer(context.secrets);

    context.subscriptions.push(
        server,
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
        vscode.commands.registerCommand('opencode-chat-ui.manageMcp', () => manageMcpServers(context.secrets)),
        vscode.commands.registerCommand('opencode-chat-ui.startServer', async () => {
            try {
                const outcome = await vscode.window.withProgress(
                    { location: vscode.ProgressLocation.Notification, title: 'Starting OpenCode...' },
                    () => server.start()
                );
                vscode.window.showInformationMessage(
                    outcome === 'started' ? 'OpenCode is running.' : 'OpenCode is already running.'
                );
                await provider.reconnect();
            } catch (error) {
                const text = error instanceof Error ? error.message : String(error);
                const choice = await vscode.window.showErrorMessage(text, 'Show Output');
                if (choice === 'Show Output') {
                    server.showOutput();
                }
            }
        }),
        vscode.commands.registerCommand('opencode-chat-ui.stopServer', () => {
            vscode.window.showInformationMessage(
                server.stop()
                    ? 'OpenCode stopped.'
                    : 'This extension did not start an OpenCode server, so there is nothing to stop.'
            );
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
        })
    );
}

export function deactivate() {}
