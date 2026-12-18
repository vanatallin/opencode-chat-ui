// "OpenCode: Manage MCP Servers": menus to see, connect, sign in to, add and remove MCP servers.
import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { configPath, deleteServer, saveServer } from './mcpConfig';
import { Integration, McpServer, McpServerConfig, OpenCodeClient } from './openCodeClient';
import { isLoopbackUrl, readSettings, resolvePassword } from './settings';

interface Context {
    client: OpenCodeClient;
    directory?: string;
    /** True when OpenCode runs on this machine, so its configuration files are the ones here. */
    local: boolean;
    pollMs: number;
}

type Item<T> = vscode.QuickPickItem & { value?: T };

const STATUS: Record<McpServer['status']['status'], { icon: string; text: string }> = {
    connected: { icon: '$(pass-filled)', text: 'Connected' },
    pending: { icon: '$(sync)', text: 'Connecting' },
    disabled: { icon: '$(circle-slash)', text: 'Disconnected' },
    failed: { icon: '$(error)', text: 'Failed' },
    needs_auth: { icon: '$(key)', text: 'Needs sign-in' }
};

type ServerAction = 'connect' | 'disconnect' | 'reconnect' | 'signIn' | 'signOut' | 'resources' | 'error' | 'remove';

/** Shows the server list until the user closes it. */
export async function manageMcpServers(secrets: vscode.SecretStorage, pollMs = 1000): Promise<void> {
    const settings = readSettings();
    const context: Context = {
        client: new OpenCodeClient(settings.serverUrl, await resolvePassword(secrets), settings.sendTimeoutSeconds * 1000),
        directory: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
        local: isLoopbackUrl(settings.serverUrl),
        pollMs
    };

    for (;;) {
        let servers: McpServer[];
        try {
            servers = await context.client.listMcpServers(context.directory);
        } catch (error) {
            vscode.window.showErrorMessage(`Could not list MCP servers. ${message(error)}`);
            return;
        }

        const items: Item<McpServer | 'add' | 'config' | 'refresh'>[] = servers
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(server => ({
                label: `${STATUS[server.status.status].icon} ${server.name}`,
                description: STATUS[server.status.status].text,
                detail: server.status.error,
                value: server
            }));
        items.push(
            { label: '$(add) Add server...', value: 'add' },
            { label: '$(go-to-file) Open configuration file...', value: 'config' },
            { label: '$(refresh) Refresh', value: 'refresh' }
        );

        const picked = await vscode.window.showQuickPick(items, {
            title: 'MCP servers',
            placeHolder: servers.length ? 'Choose a server' : 'No MCP servers are configured'
        });
        const value = picked?.value;
        if (!value) {
            return;
        }
        try {
            if (value === 'add') {
                await addServer(context);
            } else if (value === 'config') {
                await openConfig(context);
            } else if (value !== 'refresh') {
                await serverMenu(context, value);
            }
        } catch (error) {
            await vscode.window.showErrorMessage(message(error));
        }
    }
}

async function serverMenu(context: Context, server: McpServer) {
    const { client, directory } = context;
    const { name } = server;
    const status = server.status.status;

    let integration: Integration | undefined;
    if (server.integrationID) {
        integration = await client.getIntegration(server.integrationID, directory).catch(() => undefined);
    }
    const signedIn = integration?.connections.some(connection => connection.type === 'credential') ?? false;

    const items: Item<ServerAction>[] = [];
    const add = (label: string, value: ServerAction) => items.push({ label, value });
    if (integration?.methods.some(method => method.type === 'oauth')) {
        add(signedIn ? '$(key) Sign in again' : '$(key) Sign in', 'signIn');
    }
    if (signedIn) add('$(sign-out) Sign out', 'signOut');
    if (status === 'disabled') add('$(plug) Connect', 'connect');
    if (status === 'connected' || status === 'failed') add('$(refresh) Reconnect', 'reconnect');
    if (status === 'connected') add('$(debug-disconnect) Disconnect (until OpenCode restarts)', 'disconnect');
    if (status === 'connected') add('$(library) Show resources', 'resources');
    if (server.status.error) add('$(output) Show error', 'error');
    add('$(trash) Remove...', 'remove');

    const action = (await vscode.window.showQuickPick(items, { title: `${name}: ${STATUS[status].text}` }))?.value;
    switch (action) {
        case 'connect':
            await client.connectMcpServer(name, directory);
            break;
        case 'disconnect':
            await client.disconnectMcpServer(name, directory);
            break;
        case 'reconnect':
            await client.disconnectMcpServer(name, directory);
            await client.connectMcpServer(name, directory);
            break;
        case 'signIn':
            await signIn(context, integration as Integration);
            break;
        case 'signOut':
            await removeCredentials(client, integration as Integration);
            vscode.window.showInformationMessage(`Signed out of ${name}.`);
            break;
        case 'resources':
            await showResources(context, name);
            break;
        case 'error':
            await vscode.window.showErrorMessage(`${name}: ${server.status.error}`);
            break;
        case 'remove':
            await removeServer(context, name);
            break;
    }
}

async function removeCredentials(client: OpenCodeClient, integration: Integration) {
    for (const connection of integration.connections) {
        if (connection.type === 'credential' && connection.id) {
            await client.removeCredential(connection.id);
        }
    }
}

/** Signs in through the browser. An earlier sign-in is removed only once the new one has worked. */
async function signIn(context: Context, integration: Integration) {
    const { client, directory } = context;
    const method = integration.methods.find(candidate => candidate.type === 'oauth');
    if (!method?.id) {
        return;
    }
    if (method.form?.length) {
        throw new Error(`Signing in to ${integration.name} asks extra questions. Run "opencode mcp auth" in a terminal.`);
    }

    const attempt = await client.startOAuth(integration.id, method.id, directory);
    const cancel = () => client.cancelOAuth(integration.id, attempt.attemptID, directory).catch(() => undefined);
    const url = new URL(attempt.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        await cancel();
        throw new Error('OpenCode returned a sign-in address that is not a web page.');
    }
    await vscode.env.openExternal(vscode.Uri.parse(url.href));

    // A code has to be typed back, and so does the redirect address when the browser can't reach OpenCode.
    if (attempt.mode === 'code' || (attempt.paste && !context.local)) {
        const code = await vscode.window.showInputBox({
            title: `Sign in to ${integration.name}`,
            prompt: attempt.instructions || 'Paste the code or the address your browser was sent to.',
            ignoreFocusOut: true
        });
        if (!code) {
            await cancel();
            return;
        }
        await client.completeOAuth(integration.id, attempt.attemptID, code.trim(), directory);
    }

    const done = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: `Waiting for you to sign in to ${integration.name} in the browser...`,
            cancellable: true
        },
        async (_progress, token) => {
            while (!token.isCancellationRequested) {
                const result = await client.getOAuthStatus(integration.id, attempt.attemptID, directory);
                if (result.status === 'complete') {
                    return true;
                }
                if (result.status !== 'pending') {
                    throw new Error(`Sign-in ${result.status}${result.message ? `: ${result.message}` : '.'}`);
                }
                await new Promise(resolve => setTimeout(resolve, context.pollMs));
            }
            await cancel();
            return false;
        }
    );
    if (done) {
        await removeCredentials(client, integration);
        vscode.window.showInformationMessage(`Signed in to ${integration.name}.`);
    }
}

async function showResources(context: Context, name: string) {
    const resources = (await context.client.listMcpResources(context.directory)).filter(r => r.server === name);
    if (resources.length === 0) {
        await vscode.window.showInformationMessage(`${name} offers no resources.`);
        return;
    }
    const picked = await vscode.window.showQuickPick(
        resources.map(r => ({ label: r.name, description: r.uri, detail: r.description })),
        { title: `${name} resources`, placeHolder: 'Choose a resource to copy its address' }
    );
    if (picked) {
        await vscode.env.clipboard.writeText(picked.description);
    }
}

/** Asks where the configuration lives: this project, or all of the user's projects. */
async function pickConfigFolder(context: Context, title: string): Promise<{ directory?: string } | undefined> {
    const items: Item<{ directory?: string }>[] = [
        ...(context.directory ? [{ label: 'This project', value: { directory: context.directory } }] : []),
        { label: 'All my projects', value: {} }
    ];
    return (await vscode.window.showQuickPick(items, { title }))?.value;
}

async function openConfig(context: Context) {
    if (!context.local) {
        throw new Error('OpenCode runs on another machine, so its configuration files are not here.');
    }
    const scope = await pickConfigFolder(context, 'Open configuration for');
    if (scope) {
        await showFile(await configPath(scope.directory));
    }
}

async function showFile(file: string) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}\n', { flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
    });
    await vscode.window.showTextDocument(vscode.Uri.file(file));
}

/** Splits a command line into the program and its arguments, keeping quoted text together. */
export function splitCommand(line: string): string[] {
    return Array.from(line.matchAll(/(?:"([^"]*)"|'([^']*)'|[^\s"'])+/g), match =>
        match[0].replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single)
    );
}

function isWebAddress(value: string): boolean {
    try {
        return ['http:', 'https:'].includes(new URL(value).protocol);
    } catch {
        return false;
    }
}

async function addServer(context: Context) {
    const name = await vscode.window.showInputBox({
        title: 'Add MCP server (1/3): name',
        prompt: 'Letters, digits, - and _',
        ignoreFocusOut: true,
        validateInput: value => (/^[a-zA-Z0-9_-]+$/.test(value) ? undefined : 'Use only letters, digits, - and _')
    });
    if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
        return;
    }
    const kind = (await vscode.window.showQuickPick<Item<'remote' | 'local'>>(
        [
            { label: 'Remote', description: 'A web address', value: 'remote' },
            { label: 'Local', description: 'A program on this machine', value: 'local' }
        ],
        { title: 'Add MCP server (2/3): type', ignoreFocusOut: true }
    ))?.value;
    if (!kind) {
        return;
    }
    const target = (await vscode.window.showInputBox({
        title: `Add MCP server (3/3): ${kind === 'remote' ? 'address' : 'command'}`,
        prompt: kind === 'remote' ? 'For example https://example.com/mcp' : 'For example npx -y some-mcp-server',
        ignoreFocusOut: true
    }))?.trim();
    if (!target) {
        return;
    }
    if (kind === 'remote' && !isWebAddress(target)) {
        throw new Error(`Not a web address: ${target}`);
    }
    const server: McpServerConfig = kind === 'remote'
        ? { type: 'remote', url: target }
        : { type: 'local', command: splitCommand(target) };

    const scope = context.local ? await pickConfigFolder(context, 'Save the server for') : undefined;
    if (context.local && !scope) {
        return;
    }
    await context.client.addMcpServer(name, server, context.directory);

    if (!scope) {
        vscode.window.showInformationMessage(`Added ${name} until OpenCode restarts.`);
        return;
    }
    const file = await configPath(scope.directory);
    if (await saveServer(file, name, server)) {
        vscode.window.showInformationMessage(`Added ${name} and saved it in ${file}.`);
        return;
    }
    await vscode.env.clipboard.writeText(`${JSON.stringify(name)}: ${JSON.stringify(server, null, 2)}`);
    await showFile(file);
    vscode.window.showWarningMessage(
        `Added ${name} until OpenCode restarts. ${file} has comments or an older layout, so it was not changed. ` +
        'The entry is on your clipboard: paste it under "mcp" > "servers".'
    );
}

async function removeServer(context: Context, name: string) {
    const confirmed = await vscode.window.showWarningMessage(
        `Remove the MCP server "${name}"?`,
        { modal: true, detail: 'It is removed from OpenCode and from your configuration files.' },
        'Remove'
    );
    if (confirmed !== 'Remove') {
        return;
    }
    // Files first: if OpenCode reloads them while we work, it must not bring the server back.
    const manual: string[] = [];
    if (context.local) {
        const folders = context.directory ? [context.directory, undefined] : [undefined];
        for (const directory of folders) {
            const file = await configPath(directory);
            if ((await deleteServer(file, name)) === 'manual') {
                manual.push(file);
            }
        }
    }
    await context.client.removeMcpServer(name, context.directory).catch(error => {
        if (!/not found/i.test(message(error))) throw error;
    });
    if (manual.length) {
        await vscode.window.showWarningMessage(`${name} is removed for now. Also delete it from ${manual.join(' and ')}, or it returns when OpenCode restarts.`);
    } else {
        vscode.window.showInformationMessage(`Removed ${name}.`);
    }
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
