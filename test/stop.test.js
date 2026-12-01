const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { createProvider, attach, loadPage, closeAllPages, waitFor } = require('./helpers/webview');

let server;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode({ replyDelayMs: 4000 });
    stub.state.config = { serverUrl: server.url, ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    closeAllPages();
    await server.close();
});

async function connected() {
    const view = attach(createProvider());
    view.fromWebview({ command: 'ready' });
    await waitFor(() => view.sent.some(m => m.command === 'modelList' && m.models.length > 0), 15000, 'model list');
    return view;
}

test('stopping a running reply asks OpenCode to interrupt it, and the reply shows as stopped', async () => {
    const page = await connected();
    page.fromWebview({ command: 'sendMessage', text: 'a long one', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'busy' && m.busy === true), 5000, 'busy');

    const started = Date.now();
    page.fromWebview({ command: 'stop' });
    await waitFor(() => page.sent.some(m => m.command === 'receiveMessage'), 5000, 'stopped reply');

    assert.ok(Date.now() - started < 4000, 'the reply stopped well before the 4 second delay');
    assert.equal(page.sent.find(m => m.command === 'receiveMessage').text, '*Stopped.*');
    assert.equal(page.sent.filter(m => m.command === 'busy').pop().busy, false, 'the chat is no longer busy');
    assert.ok(server.requests.some(r => r.method === 'POST' && r.path.endsWith('/interrupt')), 'OpenCode was asked to stop');
});

test('stop does nothing when no reply is running', async () => {
    const page = await connected();
    page.fromWebview({ command: 'stop' });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(server.requests.some(r => r.path.endsWith('/interrupt')), false);
});

test('the stop button is shown only while a reply runs, and asks the extension to stop', () => {
    const view = attach(createProvider());
    const page = loadPage(view, { connect: false });
    page.deliver({ command: 'modelList', models: [{ id: 'opencode/m1', name: 'Model One (opencode)' }] });
    assert.equal(page.$('#stop-button').hidden, true);

    page.type('#message-input', 'hello');
    page.click('#send-button');
    assert.equal(page.$('#stop-button').hidden, false, 'visible while busy');

    page.click('#stop-button');
    assert.equal(page.fromPage.find(m => m.command === 'stop') !== undefined, true);
    assert.equal(page.$('#stop-button').disabled, true, 'disabled so it is not sent twice');

    page.deliver({ command: 'busy', busy: false });
    assert.equal(page.$('#stop-button').hidden, true, 'hidden again when the reply ends');
});
