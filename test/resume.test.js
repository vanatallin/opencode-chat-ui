const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { createProvider, attach, waitFor } = require('./helpers/webview');

let server;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode({ replyDelayMs: 4000 });
    stub.state.config = { serverUrl: server.url, ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    await server.close();
});

test('opening a chat that is still running shows it as busy, with a stop that works', async () => {
    // The first window starts a reply.
    const first = attach(createProvider());
    first.fromWebview({ command: 'ready' });
    await waitFor(() => first.sent.some(m => m.command === 'modelList' && m.models.length > 0), 15000, 'model list');
    first.fromWebview({ command: 'sendMessage', text: 'a slow one', modelId: 'opencode/m1' });
    await waitFor(() => server.sessions.size > 0, 5000, 'session');
    const sessionId = [...server.sessions.keys()][0];

    // A second window opens that chat while it is still running.
    const second = attach(createProvider());
    second.fromWebview({ command: 'ready' });
    await waitFor(() => second.sent.some(m => m.command === 'modelList' && m.models.length > 0), 15000, 'model list (second)');
    second.fromWebview({ command: 'openSession', sessionId });
    await waitFor(() => second.sent.some(m => m.command === 'busy' && m.busy === true), 5000, 'busy when reopened');

    // The stop button is available (busy is shown), so stopping from here ends the run.
    second.fromWebview({ command: 'stop' });
    await waitFor(() => second.sent.filter(m => m.command === 'busy').pop().busy === false, 8000, 'stopped from the reopened chat');
    assert.ok(server.requests.some(r => r.method === 'POST' && r.path.endsWith('/interrupt')), 'OpenCode was asked to stop');
});
