// Shared types for the extension host and the webview.

/** A model shown in the dropdown. `id` is "providerID/modelID". */
export interface ModelOption {
    id: string;
    name: string;
}

/** Messages sent from the webview to the extension host. */
export type WebviewToExtension =
    | { command: 'ready' }
    | { command: 'sendMessage'; text: string; modelId: string }
    | { command: 'selectModel'; modelId: string }
    | { command: 'newChat' }
    | { command: 'refresh' }
    | { command: 'openHistory' }
    | { command: 'openSession'; sessionId: string }
    | { command: 'openLink'; href: string }
    /** The user's answer to a permission request shown in the chat. */
    | { command: 'replyPermission'; requestId: string; decision: 'once' | 'always' | 'reject' };

/** Messages sent from the extension host to the webview. */
export type ExtensionToWebview =
    | { command: 'modelList'; models: ModelOption[] }
    | { command: 'receiveMessage'; text: string }
    | { command: 'error'; text: string }
    | { command: 'busy'; busy: boolean }
    | { command: 'progress'; started: boolean; thinking: string; tools: { name: string; status: string }[]; answer: string }
    | { command: 'reset' }
    | { command: 'restore'; messages: ChatEntry[] }
    | { command: 'history'; items: HistoryItem[] }
    /** Session totals for the line under the header. An empty summary hides the line. */
    | { command: 'stats'; summary: string; detail: string }
    /** Permission requests waiting for the user. An empty list hides the banner. */
    | { command: 'permissions'; requests: { id: string; action: string; resources: string[] }[] };

/** A past chat listed in the history menu. */
export interface HistoryItem {
    id: string;
    title: string;
    updated: number;
    directory: string;
}

/** One message in the visible transcript. */
export interface ChatEntry {
    role: 'user' | 'assistant' | 'error';
    text: string;
}
