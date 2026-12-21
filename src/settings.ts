import * as vscode from 'vscode';

/** Key under which the OpenCode server password is kept in VS Code's secret storage (OS keychain). */
export const PASSWORD_SECRET_KEY = 'opencode-chat-ui.serverPassword';

const DEFAULT_SERVER_URL = 'http://127.0.0.1:4096';
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_OPENCODE_PATH = 'opencode';
const DEFAULT_SEND_TIMEOUT_SECONDS = 60;
const DEFAULT_REPLY_TIMEOUT_MINUTES = 10;

export interface ExtensionSettings {
    serverUrl: string;
    ollamaUrl: string;
    /** The opencode executable used by "OpenCode: Start Server": a name found on the PATH, or a full path. */
    opencodePath: string;
    sendTimeoutSeconds: number;
    /** How long a reply may show no sign of life, with OpenCode not reporting it as running, before giving up. */
    replyTimeoutMinutes: number;
    /** Actions (for example "websearch") that OpenCode must ask about before running, in new chats. */
    askBeforeActions: string[];
    /** Deprecated plain-text setting, read only as a fallback. */
    legacyPassword: string;
}

export function readSettings(): ExtensionSettings {
    const config = vscode.workspace.getConfiguration('opencode-chat-ui');
    const timeout = config.get<number>('sendTimeoutSeconds') ?? DEFAULT_SEND_TIMEOUT_SECONDS;
    const replyTimeout = config.get<number>('replyTimeoutMinutes') ?? DEFAULT_REPLY_TIMEOUT_MINUTES;
    return {
        serverUrl: config.get<string>('serverUrl') || DEFAULT_SERVER_URL,
        ollamaUrl: config.get<string>('ollamaUrl') || DEFAULT_OLLAMA_URL,
        opencodePath: (config.get<string>('opencodePath') || '').trim() || DEFAULT_OPENCODE_PATH,
        sendTimeoutSeconds: Math.min(3600, Math.max(1, timeout)),
        replyTimeoutMinutes: Math.min(240, Math.max(1, replyTimeout)),
        askBeforeActions: (config.get<string[]>('askBeforeActions') ?? []).filter(action => typeof action === 'string' && action.trim() !== '').map(action => action.trim()),
        legacyPassword: config.get<string>('serverPassword') || ''
    };
}

/** Saved password first, then the deprecated setting, then OPENCODE_SERVER_PASSWORD. */
export async function resolvePassword(secrets: vscode.SecretStorage): Promise<string> {
    return (await secrets.get(PASSWORD_SECRET_KEY)) || readSettings().legacyPassword || process.env.OPENCODE_SERVER_PASSWORD || '';
}

/** True for addresses that only this machine can reach. */
export function isLoopbackUrl(url: string): boolean {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Saves the password (or removes it when empty). Returns a warning when the password would be
 * sent to a non-local server over plain HTTP, where it can be read by anyone on the network path.
 */
export async function savePassword(secrets: vscode.SecretStorage, password: string): Promise<string | undefined> {
    if (password === '') {
        await secrets.delete(PASSWORD_SECRET_KEY);
        return undefined;
    }
    await secrets.store(PASSWORD_SECRET_KEY, password);

    const url = new URL(readSettings().serverUrl);
    if (url.protocol === 'http:' && !isLoopbackUrl(url.href)) {
        return `The server URL ${url.origin} is not on this machine and uses plain HTTP, so the password would travel unencrypted. Use an https:// address.`;
    }
    return undefined;
}
