import * as vscode from 'vscode';
import { AvailableModel, FormAnswer, FormInfo, OpenCodeClient, PermissionDecision, PermissionRequest, toTranscript } from './openCodeClient';
import { listInstalledOllamaModels, normalizeOllamaName } from './ollama';
import { readSettings, resolvePassword } from './settings';
import { describeStats } from './sessionStats';
import { ChatEntry, ExtensionToWebview, HistoryItem, ModelOption, Step, WebviewToExtension } from './types';

export class OpenCodeChatViewProvider implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    /** OpenCode session for the current chat; created on the first message. */
    private sessionId?: string;
    private busy = false;
    /**
     * Increases every time the visible chat changes (new chat, opened chat).
     * A reply that was started in an earlier chat still runs on the server, but its results are
     * no longer shown here; it appears in the history instead.
     */
    private runId = 0;
    /** Visible transcript, replayed when the sidebar is shown again. */
    private transcript: ChatEntry[] = [];
    /** Permission requests currently waiting for the user in the visible chat. */
    private pendingPermissions: PermissionRequest[] = [];
    /** Questions from the model currently waiting for an answer in the visible chat. */
    private pendingForms: FormInfo[] = [];
    /** Set when the user presses Stop; applied to the run as soon as the message has been sent. */
    private stopRequested = false;
    /** Context window sizes by "providerID/modelID", from the model list. */
    private modelContextLimits = new Map<string, number>();

    constructor(private readonly extensionUri: vscode.Uri, private readonly secrets: vscode.SecretStorage) {}

    public resolveWebviewView(webviewView: vscode.WebviewView) {
        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.extensionUri]
        };
        webviewView.webview.html = this.getHtml(webviewView.webview);

        // The webview is recreated when the sidebar is closed and reopened, so restore the transcript.
        if (this.transcript.length > 0) {
            this.post({ command: 'restore', messages: this.transcript });
        }
        this.post({ command: 'busy', busy: this.busy });
        if (this.sessionId) {
            void this.sendStats(this.sessionId);
        }

        const messageSubscription = webviewView.webview.onDidReceiveMessage((message: WebviewToExtension) => {
            void this.handleMessage(message);
        });

        webviewView.onDidDispose(() => {
            messageSubscription.dispose();
            this.view = undefined;
        });
    }

    /** Starts a new chat: the next message creates a new OpenCode session. */
    public newChat() {
        this.switchChat();
        this.sessionId = undefined;
        this.transcript = [];
        this.post({ command: 'reset' });
        this.post({ command: 'stats', summary: '', detail: '' });
    }

    /** Reconnects to OpenCode and reloads the model list, for example after the server was started. */
    public async reconnect() {
        await this.refresh();
    }

    /** Shows an earlier chat from OpenCode and continues it with the next message. */
    private async openSession(sessionId: string) {
        this.switchChat();
        try {
            const messages = await (await this.createClient()).listAllMessages(sessionId);
            this.sessionId = sessionId;
            this.transcript = toTranscript(messages);
            this.post({ command: 'restore', messages: this.transcript });
            void this.sendStats(sessionId);
            void this.watchIfRunning(sessionId);
        } catch (error) {
            this.postError(error);
        }
    }

    /** Sends the session totals and the last reply's context use to the chat header. */
    private async sendStats(sessionId: string) {
        try {
            const { stats, lastTurnModel } = await (await this.createClient()).getSessionStats(sessionId);
            if (this.sessionId !== sessionId) {
                return; // the visible chat changed while this was loading
            }
            const contextLimit = lastTurnModel
                ? this.modelContextLimits.get(`${lastTurnModel.providerID}/${lastTurnModel.id}`)
                : undefined;
            const { summary, detail } = describeStats({ ...stats, contextLimit });
            this.post({ command: 'stats', summary, detail });
        } catch {
            // The figures are optional; leave the line empty rather than show an error.
            this.post({ command: 'stats', summary: '', detail: '' });
        }
    }

    /**
     * A chat that is still running (started elsewhere, or before it was opened here) is shown as busy, so the
     * stop button is available. The busy state clears when OpenCode reports the run has finished, or when
     * another chat is opened.
     */
    private async watchIfRunning(sessionId: string) {
        const run = this.runId;
        const client = await this.createClient();
        try {
            if (!(await client.listRunningSessionIds()).has(sessionId)) {
                return;
            }
        } catch {
            return;
        }
        if (run !== this.runId) {
            return;
        }
        this.busy = true;
        this.post({ command: 'busy', busy: true });

        while (run === this.runId) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            if (run !== this.runId) {
                return;
            }
            try {
                if (!(await client.listRunningSessionIds()).has(sessionId)) {
                    break;
                }
            } catch {
                break;
            }
        }
        if (run === this.runId) {
            this.setBusy(false);
            void this.sendStats(sessionId);
        }
    }

    /** Lists recent chats for the history menu. */
    private async sendHistory() {
        try {
            const client = await this.createClient();
            const [sessions, running] = await Promise.all([
                client.listSessions(),
                // If the running list can't be read, show the history without the indicator.
                client.listRunningSessionIds().catch(() => new Set<string>())
            ]);
            const items: HistoryItem[] = sessions.map(session => ({ ...session, running: running.has(session.id) }));
            this.post({ command: 'history', items });
        } catch (error) {
            this.post({ command: 'history', items: [] });
            this.postError(error);
        }
    }

    /** Stops showing the current run in the chat. The run itself is not interrupted. */
    private switchChat() {
        this.runId++;
        this.busy = false;
        this.post({ command: 'busy', busy: false });
        this.showPermissions([]);
        this.showForms([]);
    }

    private async handleMessage(message: WebviewToExtension) {
        switch (message.command) {
            case 'ready':
                await this.sendModelList();
                return;
            case 'selectModel':
                // The selected model is sent with every message, so nothing to store here.
                return;
            case 'sendMessage':
                await this.handleSendMessage(message.text, message.modelId);
                return;
            case 'newChat':
                this.newChat();
                return;
            case 'manageMcp':
                await vscode.commands.executeCommand('opencode-chat-ui.manageMcp');
                return;
            case 'refresh':
                await this.refresh();
                return;
            case 'openHistory':
                await this.sendHistory();
                return;
            case 'openSession':
                await this.openSession(message.sessionId);
                return;
            case 'openLink':
                this.openLink(message.href);
                return;
            case 'replyPermission':
                await this.answerPermission(message.requestId, message.decision);
                return;
            case 'replyForm':
                await this.answerForm(message.formId, message.answer);
                return;
            case 'cancelForm':
                await this.cancelForm(message.formId);
                return;
            case 'stop':
                await this.stopReply();
                return;
        }
    }

    /** Opens a link from a reply in the browser. Only web and mail links are allowed. */
    private openLink(href: string) {
        let url: URL;
        try {
            url = new URL(href);
        } catch {
            return;
        }
        if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') {
            void vscode.env.openExternal(vscode.Uri.parse(url.href));
        }
    }

    /** Reloads OpenCode's configuration and reloads the model list. Works without restarting the server. */
    private async refresh() {
        try {
            await (await this.createClient()).reloadConfig();
        } catch {
            // Unreachable servers are reported by sendModelList below.
        }
        await this.sendModelList();
    }

    /** Sends the model list to the webview. */
    private async sendModelList() {
        try {
            const models = await this.loadSettledModels();
            for (const model of models) {
                if (model.contextLimit) {
                    this.modelContextLimits.set(`${model.providerID}/${model.id}`, model.contextLimit);
                }
            }
            const visible = await this.hideUninstalledOllama(models);
            this.post({ command: 'modelList', models: visible.map(toModelOption) });
        } catch (error) {
            this.post({ command: 'modelList', models: [] });
            // A connection problem is shown in the status line, not in the chat, and clears itself when the
            // model list loads again.
            this.post({ command: 'error', text: errorText(error), transient: true });
        }
    }

    /**
     * OpenCode loads its providers after startup, so an early read can be missing some of them
     * (for example Ollama). Read until the count is non-zero and unchanged across two reads.
     * An unreachable server fails on the first read, so this does not wait needlessly.
     */
    private async loadSettledModels(): Promise<AvailableModel[]> {
        const client = await this.createClient();
        const maxAttempts = 10;
        let previousCount = -1;
        let latest: AvailableModel[] = [];

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            latest = await client.listModels();
            if (latest.length > 0 && latest.length === previousCount) {
                return latest;
            }
            previousCount = latest.length;
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
        return latest;
    }

    /**
     * OpenCode lists Ollama models from its config even when they are not installed, and those fail when used.
     * Keep only the Ollama models that Ollama reports as installed. If Ollama cannot be reached, none can be
     * confirmed, so all Ollama models are hidden.
     */
    private async hideUninstalledOllama(models: AvailableModel[]): Promise<AvailableModel[]> {
        if (!models.some(model => model.providerID === 'ollama')) {
            return models;
        }

        let installed: Set<string> | undefined;
        try {
            installed = await listInstalledOllamaModels(readSettings().ollamaUrl);
        } catch {
            installed = undefined;
        }

        return models.filter(model =>
            model.providerID !== 'ollama' || (installed !== undefined && installed.has(normalizeOllamaName(model.id)))
        );
    }

    private async handleSendMessage(text: string, modelId: string) {
        if (this.busy) {
            this.postError(new Error('Still waiting for the previous reply.'));
            return;
        }
        if (!modelId) {
            this.postError(new Error('Select a model first.'));
            return;
        }

        const separator = modelId.indexOf('/');
        if (separator <= 0) {
            this.postError(new Error(`Unrecognised model "${modelId}".`));
            return;
        }
        const model = { providerID: modelId.slice(0, separator), id: modelId.slice(separator + 1) };

        // Results are only shown while this run still belongs to the visible chat.
        const run = this.runId;
        const isCurrent = () => run === this.runId;

        this.record('user', text);
        this.stopRequested = false;
        this.setBusy(true);
        try {
            const client = await this.createClient();
            let sessionId = this.sessionId;
            if (!sessionId) {
                sessionId = await client.createSession(titleFrom(text), openFolder(), readSettings().askBeforeActions);
                if (!isCurrent()) {
                    return;
                }
                this.sessionId = sessionId;
            }
            await client.setModel(sessionId, model);
            const userMessageId = await client.sendPrompt(sessionId, text);
            if (this.stopRequested && isCurrent()) {
                await client.interruptSession(sessionId).catch(() => undefined);
            }
            let steps: Step[] = [];
            const reply = await client.waitForReply(
                sessionId,
                userMessageId,
                `${model.providerID}/${model.id}`,
                progress => {
                    steps = progress.steps;
                    if (isCurrent()) {
                        this.post({ command: 'progress', ...progress });
                    }
                },
                () => !isCurrent(),
                requests => {
                    if (isCurrent()) {
                        this.showPermissions(requests);
                    }
                },
                forms => {
                    if (isCurrent()) {
                        this.showForms(forms);
                    }
                },
                readSettings().replyTimeoutMinutes * 60 * 1000
            );
            if (!isCurrent()) {
                return;
            }
            this.record('assistant', reply, steps);
            this.post({ command: 'receiveMessage', text: reply });
            void this.sendStats(sessionId);
        } catch (error) {
            if (!isCurrent()) {
                return;
            }
            // Only forget the session if the server no longer has it; other errors keep the chat context.
            if (error instanceof Error && /not found/i.test(error.message)) {
                this.sessionId = undefined;
            }
            this.postError(error);
        } finally {
            if (isCurrent()) {
                this.setBusy(false);
            }
        }
    }

    private async createClient(): Promise<OpenCodeClient> {
        const settings = readSettings();
        const password = await resolvePassword(this.secrets);
        return new OpenCodeClient(settings.serverUrl, password, settings.sendTimeoutSeconds * 1000);
    }

    private setBusy(busy: boolean) {
        this.busy = busy;
        this.post({ command: 'busy', busy });
        if (!busy) {
            this.showPermissions([]);
            this.showForms([]);
        }
    }

    /** Remembers the questions waiting for an answer and shows them in the chat. */
    private showForms(forms: FormInfo[]) {
        this.pendingForms = forms;
        this.post({ command: 'forms', forms });
    }

    /**
     * Sends the user's answers to a question. Only answers to questions in the current chat are accepted,
     * and only for the fields the question defines. Each value must be text, a number, a true/false value
     * or a list of text values.
     */
    private async answerForm(formId: string, answer: FormAnswer) {
        const form = this.pendingForms.find(item => item.id === formId);
        if (!form || !this.sessionId || form.sessionID !== this.sessionId) {
            return;
        }
        if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
            return;
        }

        const fields = new Map(form.fields.map(field => [field.key, field]));
        const clean: FormAnswer = {};
        for (const [key, value] of Object.entries(answer)) {
            const field = fields.get(key);
            if (!field || field.type === 'external') {
                continue;
            }
            if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string' || typeof value === 'boolean') {
                clean[key] = value;
            } else if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
                clean[key] = value;
            }
        }

        try {
            await (await this.createClient()).replyForm(this.sessionId, formId, clean);
            this.showForms(this.pendingForms.filter(item => item.id !== formId));
        } catch (error) {
            this.postError(error);
        }
    }

    /**
     * Stops the reply running in the visible chat. OpenCode then finishes the run, and the reply shows as
     * stopped, keeping the text written so far.
     */
    private async stopReply() {
        if (!this.busy) {
            return;
        }
        // Stop is also applied once the message has been sent, in case it is pressed before that.
        this.stopRequested = true;
        if (!this.sessionId) {
            return;
        }
        try {
            await (await this.createClient()).interruptSession(this.sessionId);
        } catch (error) {
            this.postError(error);
        }
    }

    private async cancelForm(formId: string) {
        const form = this.pendingForms.find(item => item.id === formId);
        if (!form || !this.sessionId || form.sessionID !== this.sessionId) {
            return;
        }
        try {
            await (await this.createClient()).cancelForm(this.sessionId, formId);
            this.showForms(this.pendingForms.filter(item => item.id !== formId));
        } catch (error) {
            this.postError(error);
        }
    }

    /** Remembers the requests waiting for an answer and shows them in the chat. */
    private showPermissions(requests: PermissionRequest[]) {
        this.pendingPermissions = requests;
        this.post({
            command: 'permissions',
            requests: requests.map(request => ({ id: request.id, action: request.action, resources: request.resources }))
        });
    }

    /** Sends the user's answer to OpenCode. Only requests shown in the current chat can be answered. */
    private async answerPermission(requestId: string, decision: PermissionDecision) {
        if (!['once', 'always', 'reject'].includes(decision)) {
            return;
        }
        const request = this.pendingPermissions.find(item => item.id === requestId);
        if (!request || !this.sessionId || request.sessionID !== this.sessionId) {
            return;
        }
        try {
            await (await this.createClient()).replyPermission(this.sessionId, requestId, decision);
            // The reply is followed by the run; the banner updates on the next check.
            this.pendingPermissions = this.pendingPermissions.filter(item => item.id !== requestId);
            this.post({
                command: 'permissions',
                requests: this.pendingPermissions.map(item => ({ id: item.id, action: item.action, resources: item.resources }))
            });
        } catch (error) {
            this.postError(error);
        }
    }

    private postError(error: unknown) {
        const text = error instanceof Error ? error.message : String(error);
        this.record('error', text);
        this.post({ command: 'error', text });
    }

    private record(role: ChatEntry['role'], text: string, steps: Step[] = []) {
        this.transcript.push({ role, text, ...(steps.length > 0 ? { steps } : {}) });
    }

    private post(message: ExtensionToWebview) {
        void this.view?.webview.postMessage(message);
    }

    private getHtml(webview: vscode.Webview): string {
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js'));
        const markedUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'vendor', 'marked.umd.js'));
        const purifyUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'vendor', 'purify.min.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'style.css'));
        const nonce = getNonce();

        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
                <link href="${styleUri}" rel="stylesheet">
                <title>OpenCode Chat</title>
            </head>
            <body>
                <div class="chat-container">
                    <div class="chat-header">
                        <h2>OpenCode Chat</h2>
                        <div class="header-actions">
                            <button class="icon-button" id="history-button" title="Show earlier chats" aria-label="Show earlier chats"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path><path d="M12 7v5l3 2"></path></svg></button>
                            <button class="icon-button" id="refresh-button" title="Reconnect to OpenCode and reload models">&#x21bb;</button>
                        </div>
                        <div class="model-picker">
                            <input type="text" id="model-search" class="model-search" placeholder="Loading models…"
                                autocomplete="off" disabled role="combobox" aria-label="Search models"
                                aria-autocomplete="list" aria-expanded="false" aria-controls="model-list">
                            <ul id="model-list" class="model-list" role="listbox" hidden></ul>
                        </div>
                    </div>
                    <div class="connection-status" id="connection-status" hidden></div>
                    <div class="session-stats" id="session-stats" hidden></div>
                    <div class="chat-messages" id="chat-messages"></div>
                    <div class="permission-banner" id="permission-banner" hidden></div>
                    <div class="form-panel" id="form-panel" hidden></div>
                    <div class="chat-input-area">
                        <textarea class="chat-input" id="message-input" rows="1" placeholder="Type a message, or /mcp" autocomplete="off"></textarea>
                        <button class="send-button" id="send-button" disabled>Send</button>
                        <button class="stop-button" id="stop-button" title="Stop the current reply" aria-label="Stop the current reply" hidden><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect width="14" height="14" fill="currentColor"></rect></svg></button>
                    </div>
                    <div class="history-backdrop" id="history-backdrop"></div>
                    <aside class="history-drawer" id="history-drawer" aria-label="Chat history">
                        <div class="history-header">
                            <h3>Chat history</h3>
                            <button class="icon-button" id="history-close" title="Close">&#x2715;</button>
                        </div>
                        <input type="text" class="history-search" id="history-search" placeholder="Search chats…" autocomplete="off">
                        <ul class="history-list" id="history-list"></ul>
                    </aside>
                </div>
                <script nonce="${nonce}" src="${purifyUri}"></script>
                <script nonce="${nonce}" src="${markedUri}"></script>
                <script nonce="${nonce}" src="${scriptUri}"></script>
            </body>
            </html>`;
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function toModelOption(model: AvailableModel): ModelOption {
    return {
        id: `${model.providerID}/${model.id}`,
        name: `${model.name} (${model.providerID})`
    };
}

/** The first folder open in VS Code, so chats work on the files the user has open. */
function openFolder(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function titleFrom(text: string): string {
    const single = text.replace(/\s+/g, ' ').trim();
    return single.length > 60 ? `${single.slice(0, 57)}...` : single;
}

function getNonce(): string {
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let text = '';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}
