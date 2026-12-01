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

const lastHistory = sent => sent.filter(m => m.command === 'history').pop();

test('the history marks a chat as running while OpenCode is working on it, and clears the mark when it stops', async () => {
    const page = attach(createProvider());
    page.fromWebview({ command: 'ready' });
    await waitFor(() => page.sent.some(m => m.command === 'modelList' && m.models.length > 0), 15000, 'model list');

    page.fromWebview({ command: 'sendMessage', text: 'a slow question', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'busy' && m.busy === true), 5000, 'busy');
    // The chat is created just after the busy flag is set, so wait for it to exist.
    await waitFor(() => server.sessions.size > 0, 5000, 'session');
    const sessionId = [...server.sessions.keys()][0];

    page.fromWebview({ command: 'openHistory' });
    await waitFor(() => lastHistory(page.sent), 5000, 'history');
    const running = lastHistory(page.sent).items.find(item => item.id === sessionId);
    assert.equal(running.running, true, 'the chat in progress is marked');

    // Stop the reply, then the mark should go.
    page.fromWebview({ command: 'stop' });
    await waitFor(() => page.sent.filter(m => m.command === 'busy').pop().busy === false, 5000, 'stopped');

    page.fromWebview({ command: 'openHistory' });
    await waitFor(() => lastHistory(page.sent).items.find(item => item.id === sessionId), 5000, 'history again');
    await new Promise(resolve => setTimeout(resolve, 200));
    const after = [...page.sent].reverse().find(m => m.command === 'history');
    assert.equal(after.items.find(item => item.id === sessionId).running, false, 'the mark is gone once it stops');
});

test('the history shows a red dot only on running chats', () => {
    const view = attach(createProvider());
    const page = loadPage(view, { connect: false });
    page.deliver({
        command: 'history',
        items: [
            { id: 'ses_a', title: 'Still going', updated: Date.now(), directory: '/x/a', running: true },
            { id: 'ses_b', title: 'Finished', updated: Date.now(), directory: '/x/b', running: false }
        ]
    });

    const rows = page.$$('#history-list .history-item');
    assert.equal(rows.length, 2);
    assert.ok(rows[0].querySelector('.running-dot'), 'the running chat has a dot');
    assert.equal(rows[1].querySelector('.running-dot'), null, 'the finished chat has none');
});
