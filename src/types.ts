// Shared types for the extension host and the webview.

import type { FormAnswer, FormInfo } from './openCodeClient';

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
    /** The user typed /mcp. */
    | { command: 'manageMcp' }
    | { command: 'openHistory' }
    | { command: 'openSession'; sessionId: string }
    | { command: 'openLink'; href: string }
    /** The user's answer to a permission request shown in the chat. */
    | { command: 'replyPermission'; requestId: string; decision: 'once' | 'always' | 'reject' }
    /** The user's answers to a question from the model. */
    | { command: 'replyForm'; formId: string; answer: FormAnswer }
    /** The user does not want to answer a question. */
    | { command: 'cancelForm'; formId: string }
    /** The user asks to stop the reply that is running. */
    | { command: 'stop' };

/** Messages sent from the extension host to the webview. */
export type ExtensionToWebview =
    | { command: 'modelList'; models: ModelOption[] }
    | { command: 'receiveMessage'; text: string }
    /** A transient error (such as an unreachable server) goes in the status line, not the chat. */
    | { command: 'error'; text: string; transient?: boolean }
    | { command: 'busy'; busy: boolean }
    | { command: 'progress'; started: boolean; steps: Step[]; answer: string }
    | { command: 'reset' }
    | { command: 'restore'; messages: ChatEntry[] }
    | { command: 'history'; items: HistoryItem[] }
    /** Session totals for the line under the header. An empty summary hides the line. */
    | { command: 'stats'; summary: string; detail: string }
    /** Permission requests waiting for the user. An empty list hides the banner. */
    | { command: 'permissions'; requests: { id: string; action: string; resources: string[] }[] }
    /** Questions from the model waiting for the user. An empty list hides the form. */
    | { command: 'forms'; forms: FormInfo[] };

/** A past chat listed in the history menu. */
export interface HistoryItem {
    id: string;
    title: string;
    updated: number;
    directory: string;
    /** True while OpenCode is running or waiting on this chat. */
    running: boolean;
}

/** Something the model did on the way to its answer. The chat shows these folded into one line. */
export type Step =
    /** The model's reasoning. */
    | { type: 'thinking'; text: string }
    /** Text the model wrote before going on to use a tool, so it is not the final answer. */
    | { type: 'note'; text: string }
    | { type: 'tool'; name: string; status: string };

/** One message in the visible transcript. */
export interface ChatEntry {
    role: 'user' | 'assistant' | 'error';
    text: string;
    /** For replies: what the model did before answering. */
    steps?: Step[];
}
