const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { createProvider, attach, waitFor } = require('./helpers/webview');

let server;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode();
    stub.state.config = { serverUrl: server.url, ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    await server.close();
});

/** Starts a chat with one message and returns the OpenCode session it created. */
async function startChat() {
    const page = attach(createProvider());
    page.fromWebview({ command: 'ready' });
    await waitFor(() => page.sent.some(m => m.command === 'modelList' && m.models.length > 0), 15000, 'model list');
    page.fromWebview({ command: 'sendMessage', text: 'search for something', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'receiveMessage'), 15000, 'reply');
    return [...server.sessions.values()][0];
}

test('a new chat asks OpenCode to confirm the actions listed in the setting', async () => {
    stub.state.config.askBeforeActions = ['websearch'];
    const session = await startChat();
    assert.deepEqual(session.permissionRules, [{ action: 'websearch', resource: '*', effect: 'ask' }]);
});

test('with no actions listed, a new chat sends no permission rules', async () => {
    stub.state.config.askBeforeActions = [];
    const session = await startChat();
    assert.deepEqual(session.permissionRules, []);
});
