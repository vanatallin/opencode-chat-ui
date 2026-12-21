import * as http from 'http';
import * as https from 'https';
import { ChatEntry, Step } from './types';
import { contextUsedFrom, SessionStatsData, TokenUsage } from './sessionStats';

/** Username OpenCode's server uses for HTTP basic auth. */
const USERNAME = 'opencode';

/** The shortest time any single request to OpenCode may take before it is given up on. */
const MIN_REQUEST_TIMEOUT_MS = 15_000;

/** True for errors that mean "the server was too slow or the connection dropped", not "the server is gone". */
function isTransient(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ETIMEDOUT' || code === 'ECONNRESET';
}

export interface ModelRef {
    providerID: string;
    id: string;
}

export interface AvailableModel extends ModelRef {
    name: string;
    /** The model's context window in tokens, if OpenCode knows it. */
    contextLimit?: number;
}

interface ApiModel {
    id: string;
    providerID: string;
    name?: string;
    type?: string;
    limit?: { context?: number };
}

interface ApiSession {
    id: string;
    title?: string;
    time?: { created?: number; updated?: number };
    location?: { directory?: string };
}

export interface SessionSummary {
    id: string;
    title: string;
    updated: number;
    directory: string;
}

interface ApiMessagePart {
    type: string;
    text?: string;
    name?: string;
    state?: { status?: string };
}

/** A permission the model is asking for before it can continue. */
export interface PermissionRequest {
    id: string;
    sessionID: string;
    action: string;
    resources: string[];
}

export type PermissionDecision = 'once' | 'always' | 'reject';

/** A question the model asks, with the fields to fill in. */
export interface FormInfo {
    id: string;
    sessionID: string;
    title: string;
    fields: FormField[];
}

export interface FormField {
    key: string;
    type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external';
    title?: string;
    description?: string;
    required?: boolean;
    hidden?: boolean;
    when?: { key: string; op: 'eq' | 'neq'; value: string | number | boolean }[];
    format?: string;
    minLength?: number;
    maxLength?: number;
    minimum?: number;
    maximum?: number;
    default?: boolean;
    options?: { value: string; label: string; description?: string }[];
    minItems?: number;
    maxItems?: number;
    url?: string;
}

/** Answers keyed by field key. */
export type FormAnswer = Record<string, string | number | boolean | string[]>;

/** What the model is doing so far in the current turn. */
export interface ReplyProgress {
    /** True once the model has started its reply (an assistant message exists), even if no text has arrived yet. */
    started: boolean;
    /** Reasoning, tool calls and in-between text, in the order they happened. */
    steps: Step[];
    /** The text after the last tool call: the final answer once the reply has finished. */
    answer: string;
}

interface ApiMessage {
    id: string;
    type: string;
    time?: { created?: number };
    outcome?: string;
    content?: ApiMessagePart[];
    text?: string;
    payload?: { text?: string };
    model?: ModelRef;
    tokens?: TokenUsage;
}

/** An MCP server as OpenCode reports it. */
export interface McpServer {
    name: string;
    status: { status: 'connected' | 'pending' | 'disabled' | 'failed' | 'needs_auth'; error?: string };
    title?: string;
    /** Set for remote servers that can be signed in to. */
    integrationID?: string;
}

/** How to reach an MCP server, in OpenCode's configuration format. */
export type McpServerConfig = { type: 'local'; command: string[] } | { type: 'remote'; url: string };

export interface McpResource {
    server: string;
    name: string;
    uri: string;
    description?: string;
}

export interface Integration {
    id: string;
    name: string;
    methods: { id?: string; type: string; label?: string; form?: unknown[] }[];
    connections: { type: string; id?: string; label?: string }[];
}

export interface OAuthAttempt {
    attemptID: string;
    url: string;
    instructions: string;
    /** "code": the user pastes a code back. "auto": OpenCode hears from the browser by itself. */
    mode: 'auto' | 'code';
    paste?: boolean;
}

export interface OAuthStatus {
    status: 'pending' | 'complete' | 'failed' | 'expired';
    message?: string;
}

/** Query that makes OpenCode answer for the given folder's configuration. */
function locationQuery(directory?: string): string {
    return directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
}

/**
 * Minimal client for the OpenCode v2 HTTP API (started with `opencode serve`).
 * Uses Node's http/https modules so it works on the Node version bundled with VS Code.
 */
export class OpenCodeClient {
    private readonly baseUrl: URL;

    /**
     * @param sendTimeoutMs how long to wait for OpenCode to accept a message (the opencode-chat-ui.sendTimeoutSeconds
     *   setting). Other requests wait at least {@link MIN_REQUEST_TIMEOUT_MS}, or this long if that is more, so a
     *   busy server (for example one loading a large local model) does not fail the chat when the setting is raised.
     * @param requestTimeoutMs how long any other single request may wait. Only tests change this.
     */
    constructor(
        baseUrl: string,
        private readonly password: string,
        private readonly sendTimeoutMs = 60_000,
        private readonly requestTimeoutMs = Math.max(MIN_REQUEST_TIMEOUT_MS, sendTimeoutMs)
    ) {
        this.baseUrl = new URL(baseUrl);
    }

    /** Asks the server to reload its configuration, so newly added providers and models appear. */
    async reloadConfig(): Promise<void> {
        await this.request('POST', '/api/location/reload');
    }

    /** Lists chat-capable models. */
    async listModels(): Promise<AvailableModel[]> {
        const body = await this.request<{ data: ApiModel[] }>('GET', '/api/model');
        return body.data
            .filter(m => !m.type || m.type === 'chat')
            .map(m => ({
                providerID: m.providerID,
                id: m.id,
                name: m.name ?? m.id,
                contextLimit: m.limit?.context
            }));
    }

    /** Lists the most recent top-level chats, newest first. */
    async listSessions(limit = 50): Promise<SessionSummary[]> {
        const body = await this.request<{ data: ApiSession[] }>(
            'GET',
            `/api/session?limit=${limit}&order=desc&parentID=null`
        );
        return body.data.map(session => ({
            id: session.id,
            title: session.title || 'Untitled chat',
            updated: session.time?.updated ?? session.time?.created ?? 0,
            directory: session.location?.directory ?? ''
        }));
    }

    /** Loads every message of a session, oldest first, following the pagination cursor. */
    async listAllMessages(sessionId: string): Promise<ApiMessage[]> {
        const messages: ApiMessage[] = [];
        let cursor: string | null = null;

        for (let page = 0; page < 100; page++) {
            // The first page sets the order; later pages follow the cursor, which already carries it.
            const query = cursor
                ? `limit=200&cursor=${encodeURIComponent(cursor)}`
                : 'order=asc&limit=200';
            const body: { data: ApiMessage[]; cursor?: { next?: string | null } } = await this.request(
                'GET',
                `/api/session/${encodeURIComponent(sessionId)}/message?${query}`
            );
            messages.push(...body.data);
            cursor = body.cursor?.next ?? null;
            if (!cursor || body.data.length === 0) {
                break;
            }
        }
        return messages;
    }

    /**
     * Totals for a session (cost and tokens), plus the token counts of its most recent reply.
     * The last reply is looked up in the newest messages; if none of them has token counts, it is left out.
     */
    async getSessionStats(sessionId: string): Promise<{ stats: Omit<SessionStatsData, 'contextLimit'>; lastTurnModel?: ModelRef }> {
        const id = encodeURIComponent(sessionId);
        const session = await this.request<{ data: { cost?: number; tokens?: TokenUsage } }>('GET', `/api/session/${id}`);
        // Newest first, so the first reply with token counts is the most recent one.
        const recent = await this.request<{ data: ApiMessage[] }>('GET', `/api/session/${id}/message?order=desc&limit=20`);
        const lastReply = recent.data.find(message => message.type === 'assistant' && message.tokens);

        const tokens = session.data.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
        return {
            stats: {
                cost: session.data.cost ?? 0,
                tokens,
                lastTurnContext: lastReply?.tokens ? contextUsedFrom(lastReply.tokens) : undefined
            },
            lastTurnModel: lastReply?.model
        };
    }

    /** Lists the permission requests waiting for an answer in a session. */
    async listPermissions(sessionId: string): Promise<PermissionRequest[]> {
        const body = await this.request<{ data: PermissionRequest[] }>(
            'GET',
            `/api/session/${encodeURIComponent(sessionId)}/permission`
        );
        return body.data;
    }

    /** The ids of sessions that OpenCode reports as running right now. */
    async listRunningSessionIds(): Promise<Set<string>> {
        const body = await this.request<{ data: Record<string, { type?: string }> }>('GET', '/api/session/active');
        return new Set(Object.keys(body.data ?? {}));
    }

    /** Stops the reply that is running in a session. The reply keeps what was written so far. */
    async interruptSession(sessionId: string): Promise<void> {
        await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`);
    }

    /** Lists the questions waiting for an answer in a session. */
    async listForms(sessionId: string): Promise<FormInfo[]> {
        const body = await this.request<{ data: FormInfo[] }>('GET', `/api/session/${encodeURIComponent(sessionId)}/form`);
        return body.data;
    }

    /** Sends the answers to a question. The server checks them against the question's fields. */
    async replyForm(sessionId: string, formId: string, answer: FormAnswer): Promise<void> {
        await this.request(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
            { answer }
        );
    }

    /** Cancels a question, so the model gets no answer and can carry on or stop. */
    async cancelForm(sessionId: string, formId: string): Promise<void> {
        await this.request(
            'DELETE',
            `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`
        );
    }

    /** Answers a permission request: allow once, always allow, or reject. */
    async replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
        await this.request(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
            { decision }
        );
    }

    /** Creates a new session and returns its id. */
    /**
     * Creates a new session and returns its id. `directory` is the folder the session works in (the open
     * VS Code folder). Without it, OpenCode uses the folder its server was started in.
     */
    async createSession(title: string, directory?: string, askBefore: string[] = []): Promise<string> {
        // Each action in askBefore must be confirmed by the user before OpenCode runs it in this chat.
        const permissions = askBefore.map(action => ({ action, resource: '*', effect: 'ask' as const }));
        const payload = {
            title,
            ...(directory ? { location: { directory } } : {}),
            ...(permissions.length > 0 ? { permissions } : {})
        };
        const body = await this.request<{ data: { id: string } }>('POST', '/api/session', payload);
        return body.data.id;
    }

    /** Sets the model used by a session. */
    async setModel(sessionId: string, model: ModelRef): Promise<void> {
        await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model });
    }

    /** Sends a user message and returns the id of the user message it created. */
    async sendPrompt(sessionId: string, text: string): Promise<string> {
        const body = await this.request<{ data: { id: string } }>(
            'POST',
            `/api/session/${encodeURIComponent(sessionId)}/prompt`,
            { text },
            this.sendTimeoutMs
        );
        return body.data.id;
    }

    /**
     * Polls the session until the reply to `userMessageId` has finished.
     * `onProgress` is called on every poll with the reasoning, tool calls and answer so far.
     * `shouldStop` lets the caller stop watching (the reply itself keeps running on the server).
     * Throws if the run did not succeed, the timeout expires, or the caller stopped watching.
     */
    async waitForReply(
        sessionId: string,
        userMessageId: string,
        modelLabel: string,
        onProgress: (progress: ReplyProgress) => void = () => undefined,
        shouldStop: () => boolean = () => false,
        onPermissions: (requests: PermissionRequest[]) => void = () => undefined,
        onForms: (forms: FormInfo[]) => void = () => undefined,
        timeoutMs = 10 * 60 * 1000
    ): Promise<string> {
        let deadline = Date.now() + timeoutMs;
        let lastSnapshot = '';
        let lastPermissions = '';
        let lastForms = '';

        while (Date.now() < deadline) {
            if (shouldStop()) {
                throw new Error('Stopped watching the reply.');
            }

            // Permission requests are reported as they appear. Time spent waiting for an answer does not
            // count against the limit, because it depends on the user, not on OpenCode.
            let pending: PermissionRequest[] = [];
            try {
                pending = await this.listPermissions(sessionId);
            } catch {
                // Older servers may not have the permission routes; the reply itself will still be followed.
            }
            const permissionSnapshot = JSON.stringify(pending.map(request => request.id));
            if (permissionSnapshot !== lastPermissions) {
                lastPermissions = permissionSnapshot;
                onPermissions(pending);
            }

            // Questions from the model are reported the same way.
            let questions: FormInfo[] = [];
            try {
                questions = await this.listForms(sessionId);
            } catch {
                // Older servers may not have the form routes.
            }
            const formSnapshot = JSON.stringify(questions.map(form => form.id));
            if (formSnapshot !== lastForms) {
                lastForms = formSnapshot;
                onForms(questions);
            }

            if (pending.length > 0 || questions.length > 0) {
                deadline += 1000;
            }
            let body: { data: ApiMessage[] };
            try {
                body = await this.request<{ data: ApiMessage[] }>(
                    'GET',
                    `/api/session/${encodeURIComponent(sessionId)}/message`
                );
            } catch (error) {
                // A slow answer or a dropped connection says nothing about the reply, which keeps running on the
                // server. Try again until the time limit, instead of giving up on a reply that may be fine.
                if (isTransient(error)) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    continue;
                }
                throw error;
            }

            // The API lists newest first. Everything before the user message is a reply to it.
            const index = body.data.findIndex(m => m.id === userMessageId);
            if (index > 0) {
                const newer = body.data.slice(0, index).reverse(); // oldest first
                const progress = collectProgress(newer);

                const snapshot = JSON.stringify(progress);
                if (snapshot !== lastSnapshot) {
                    lastSnapshot = snapshot;
                    onProgress(progress);
                    // The reply is moving, so the limit counts from the latest sign of life.
                    deadline = Math.max(deadline, Date.now() + timeoutMs);
                }

                const idle = newer.find(m => m.type === 'idle');
                if (idle) {
                    const finished = withFinalAnswer(progress);
                    if (finished !== progress) {
                        onProgress(finished);
                    }
                    if (idle.outcome === 'interrupted') {
                        // The user stopped the reply on purpose: keep what was written and say so.
                        const written = finished.answer.trim();
                        return written ? `${written}\n\n*Stopped.*` : '*Stopped.*';
                    }
                    if (idle.outcome && idle.outcome !== 'succeeded') {
                        throw new Error(
                            `OpenCode could not get a reply from ${modelLabel} (run ${idle.outcome}). ` +
                            'Check that the model is installed and its provider (for example Ollama) is running.'
                        );
                    }
                    return finished.answer.trim() || '(no text in reply)';
                }
            }

            await new Promise(resolve => setTimeout(resolve, 1000));

            // Out of time with no sign of life. A long tool call or a slow model can be silent for a while, so ask
            // OpenCode whether the session is still running, and keep waiting if it is.
            if (Date.now() >= deadline && !shouldStop()) {
                // If the check itself fails, nothing is known about the session, so keep waiting rather than
                // report a reply that may be fine as dead. The user can still press Stop.
                const stillRunning = await this.listRunningSessionIds().then(ids => ids.has(sessionId), () => true);
                if (stillRunning) {
                    deadline = Date.now() + timeoutMs;
                }
            }
        }

        throw new Error('Timed out waiting for OpenCode to reply. It stopped responding and reported no activity.');
    }

    // ----- MCP servers. `directory` picks the folder whose configuration applies. -----

    async listMcpServers(directory?: string): Promise<McpServer[]> {
        return (await this.request<{ data: McpServer[] }>('GET', `/api/mcp${locationQuery(directory)}`)).data;
    }

    /** Adds or replaces a server in the running OpenCode. It is not written to any configuration file. */
    async addMcpServer(name: string, config: McpServerConfig, directory?: string): Promise<void> {
        await this.request('PUT', `${this.mcpPath(name)}${locationQuery(directory)}`, { config });
    }

    /** Removes a server from the running OpenCode. */
    async removeMcpServer(name: string, directory?: string): Promise<void> {
        await this.request('DELETE', `${this.mcpPath(name)}${locationQuery(directory)}`);
    }

    async connectMcpServer(name: string, directory?: string): Promise<void> {
        await this.request('POST', `${this.mcpPath(name)}/connect${locationQuery(directory)}`);
    }

    async disconnectMcpServer(name: string, directory?: string): Promise<void> {
        await this.request('POST', `${this.mcpPath(name)}/disconnect${locationQuery(directory)}`);
    }

    /** Resources offered by the connected servers. */
    async listMcpResources(directory?: string): Promise<McpResource[]> {
        const body = await this.request<{ data: { resources: McpResource[] } }>('GET', `/api/mcp/resource${locationQuery(directory)}`);
        return body.data.resources;
    }

    private mcpPath(name: string): string {
        return `/api/experimental/mcp/${encodeURIComponent(name)}`;
    }

    // ----- Signing in -----

    async getIntegration(id: string, directory?: string): Promise<Integration> {
        return (await this.request<{ data: Integration }>('GET', `/api/integration/${encodeURIComponent(id)}${locationQuery(directory)}`)).data;
    }

    async startOAuth(integrationID: string, methodID: string, directory?: string): Promise<OAuthAttempt> {
        const path = `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth${locationQuery(directory)}`;
        return (await this.request<{ data: OAuthAttempt }>('POST', path, { methodID })).data;
    }

    async getOAuthStatus(integrationID: string, attemptID: string, directory?: string): Promise<OAuthStatus> {
        const path = `${this.attemptPath(integrationID, attemptID)}${locationQuery(directory)}`;
        return (await this.request<{ data: OAuthStatus }>('GET', path)).data;
    }

    async completeOAuth(integrationID: string, attemptID: string, code: string, directory?: string): Promise<void> {
        await this.request('POST', `${this.attemptPath(integrationID, attemptID)}/complete${locationQuery(directory)}`, { code });
    }

    async cancelOAuth(integrationID: string, attemptID: string, directory?: string): Promise<void> {
        await this.request('DELETE', `${this.attemptPath(integrationID, attemptID)}${locationQuery(directory)}`);
    }

    /** Deletes a stored sign-in. */
    async removeCredential(credentialID: string): Promise<void> {
        await this.request('DELETE', `/api/credential/${encodeURIComponent(credentialID)}`);
    }

    private attemptPath(integrationID: string, attemptID: string): string {
        return `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`;
    }

    private request<T = unknown>(method: string, path: string, payload?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
        const url = new URL(path, this.baseUrl);
        const transport = url.protocol === 'https:' ? https : http;
        const data = payload === undefined ? undefined : JSON.stringify(payload);
        const auth = Buffer.from(`${USERNAME}:${this.password}`).toString('base64');

        return new Promise<T>((resolve, reject) => {
            const req = transport.request(
                url,
                {
                    method,
                    timeout: timeoutMs,
                    headers: {
                        Authorization: `Basic ${auth}`,
                        Accept: 'application/json',
                        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
                    }
                },
                res => {
                    let raw = '';
                    res.setEncoding('utf8');
                    res.on('data', chunk => (raw += chunk));
                    res.on('end', () => {
                        let parsed: any;
                        try {
                            parsed = raw ? JSON.parse(raw) : {};
                        } catch {
                            reject(new Error(`Unexpected response from ${url.origin} (is it an OpenCode server?).`));
                            return;
                        }
                        if ((res.statusCode ?? 500) >= 400) {
                            if (res.statusCode === 401) {
                                reject(new Error('OpenCode rejected the password. Check opencode-chat-ui.serverPassword.'));
                                return;
                            }
                            reject(new Error(parsed?.message ?? `HTTP ${res.statusCode}`));
                            return;
                        }
                        resolve(parsed as T);
                    });
                }
            );

            req.on('timeout', () =>
                req.destroy(Object.assign(new Error(`Timed out waiting for ${url.origin} to answer.`), { code: 'ETIMEDOUT' }))
            );
            req.on('error', (error: NodeJS.ErrnoException) => {
                if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
                    reject(new Error(`Cannot reach OpenCode at ${url.origin}. Run "OpenCode: Start Server" from the Command Palette, or start it with "opencode serve", then click the reload button in the chat. Or fix opencode-chat-ui.serverUrl.`));
                    return;
                }
                reject(error);
            });
            if (data) {
                req.write(data);
            }
            req.end();
        });
    }
}

export function toTranscript(messages: ApiMessage[]): ChatEntry[] {
    const entries: ChatEntry[] = [];
    // The assistant messages since the last user message: together they are one reply.
    let reply: ApiMessage[] = [];

    const endReply = () => {
        const { steps, answer } = withFinalAnswer(collectProgress(reply));
        reply = [];
        const text = answer.trim();
        if (text || steps.length > 0) {
            entries.push({ role: 'assistant', text, ...(steps.length > 0 ? { steps } : {}) });
        }
    };

    for (const message of messages) {
        if (message.type === 'user') {
            endReply();
            const text = message.text ?? message.payload?.text ?? '';
            if (text) {
                entries.push({ role: 'user', text });
            }
        } else if (message.type === 'assistant') {
            reply.push(message);
        }
    }
    endReply();
    return entries;
}

/** Builds the in-progress view of a reply from the assistant messages, oldest first. */
function collectProgress(messages: ApiMessage[]): ReplyProgress {
    const progress: ReplyProgress = { started: false, steps: [], answer: '' };
    // Text is the answer until a tool call follows it, which shows it was only a note along the way.
    let text: string[] = [];

    for (const message of messages) {
        if (message.type !== 'assistant') {
            continue;
        }
        progress.started = true;
        for (const part of message.content ?? []) {
            if (part.type === 'reasoning' && part.text?.trim()) {
                progress.steps.push({ type: 'thinking', text: part.text });
            } else if (part.type === 'text' && part.text?.trim()) {
                text.push(part.text);
            } else if (part.type === 'tool') {
                progress.steps.push(...text.map(note => ({ type: 'note' as const, text: note })));
                text = [];
                progress.steps.push({ type: 'tool', name: part.name ?? 'tool', status: part.state?.status ?? 'pending' });
            }
        }
    }
    progress.answer = text.join('\n\n');
    return progress;
}

/**
 * For a finished reply. If the model ended on a tool call (for example updating a to-do list after answering),
 * the last thing it wrote is its answer and must not stay folded away.
 */
function withFinalAnswer(progress: ReplyProgress): ReplyProgress {
    if (progress.answer) {
        return progress;
    }
    const last = progress.steps.map(step => step.type).lastIndexOf('note');
    const note = progress.steps[last];
    if (note?.type !== 'note') {
        return progress;
    }
    return { ...progress, steps: progress.steps.filter((_, index) => index !== last), answer: note.text };
}
