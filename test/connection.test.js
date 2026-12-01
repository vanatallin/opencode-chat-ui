const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { createProvider, attach, loadPage, closeAllPages, waitFor } = require('./helpers/webview');

let server;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode();
});

afterEach(async () => {
    closeAllPages();
    await server.close();
});

/** A URL where nothing is listening, as when OpenCode is not running. */
async function closedUrl() {
    const gone = await startFakeOpenCode();
    const url = gone.url;
    await gone.close();
    return url;
}

test('an unreachable server is shown in the status line, not in the chat, and does not stay in the transcript', async () => {
    stub.state.config = { serverUrl: await closedUrl(), ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());

    const provider = createProvider();
    const first = attach(provider);
    first.fromWebview({ command: 'ready' });
    await waitFor(() => first.sent.some(m => m.command === 'error'), 10000, 'connection error');

    const error = first.sent.find(m => m.command === 'error');
    assert.equal(error.transient, true, 'it is marked as a connection problem');
    assert.match(error.text, /Cannot reach OpenCode/);

    // Reopening the sidebar must not bring the connection error back into the chat.
    const reopened = attach(provider);
    assert.equal(reopened.sent.some(m => m.command === 'restore'), false, 'nothing to restore');
});

test('starting OpenCode and reloading the models clears the connection status', async () => {
    const url = await closedUrl();
    stub.state.config = { serverUrl: url, ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());

    const provider = createProvider();
    const page = attach(provider);
    page.fromWebview({ command: 'ready' });
    await waitFor(() => page.sent.some(m => m.command === 'error'), 10000, 'connection error');

    // OpenCode starts: the next reload reaches it.
    stub.state.config.serverUrl = server.url;
    page.fromWebview({ command: 'refresh' });
    await waitFor(() => page.sent.filter(m => m.command === 'modelList').some(m => m.models.length > 0), 15000, 'models after start');

    // The page clears the status line when the list arrives, so check that the page does.
    const view = attach(createProvider());
    const dom = loadPage(view, { connect: false });
    dom.deliver({ command: 'error', text: 'Cannot reach OpenCode', transient: true });
    assert.equal(dom.$('#connection-status').hidden, false);
    dom.deliver({ command: 'modelList', models: [{ id: 'opencode/m1', name: 'Model One (opencode)' }] });
    assert.equal(dom.$('#connection-status').hidden, true, 'the status line clears when the models load');
    assert.equal(dom.$$('.message.error').length, 0, 'and the error was never a chat message');
});
