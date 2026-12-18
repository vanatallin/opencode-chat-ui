const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { startFakeOllama } = require('./helpers/fake-ollama');
const { createProvider, attach, waitFor } = require('./helpers/webview');

let server;
let view;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode();
    stub.state.config = {
        serverUrl: server.url,
        // Nothing listens here, so Ollama models are hidden, as on a machine without Ollama.
        ollamaUrl: 'http://127.0.0.1:1'
    };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    await server.close();
});

/** A provider attached to a fake webview, with the model list already loaded. */
async function connectedView() {
    const provider = createProvider();
    view = attach(provider);
    view.fromWebview({ command: 'ready' });
    await waitFor(() => view.sent.some(m => m.command === 'modelList'), 15000, 'model list');
    return view;
}

const messagesOf = (sent, command) => sent.filter(m => m.command === command);
const lastReply = sent => messagesOf(sent, 'receiveMessage').pop();

test('lists chat models and hides Ollama models when Ollama is not reachable', async () => {
    const page = await connectedView();
    const list = messagesOf(page.sent, 'modelList').pop();
    assert.deepEqual(
        list.models.map(model => model.id),
        ['opencode/m1', 'opencode/nolimit', 'opencode/broken']
    );
});

test('a message gets live progress and then the final reply', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'hello', modelId: 'opencode/m1' });

    await waitFor(() => lastReply(page.sent), 15000, 'reply');
    assert.equal(lastReply(page.sent).text, 'Reply to: hello');

    const progress = messagesOf(page.sent, 'progress');
    assert.ok(progress.some(p => p.steps.some(step => step.text === 'Thinking about it')), 'thinking was shown while it ran');
    assert.ok(progress.some(p => p.started === true), 'the model was marked as started');

    const busy = messagesOf(page.sent, 'busy').map(m => m.busy);
    assert.ok(busy.includes(true), 'the chat was marked busy while the reply ran');
    assert.equal(busy[busy.length - 1], false, 'and not busy afterwards');
});

test('starting a new chat during a reply frees the send button and hides the old reply', async () => {
    server.options.replyDelayMs = 1500;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'first', modelId: 'opencode/m1' });
    await waitFor(() => messagesOf(page.sent, 'busy').some(m => m.busy === true), 5000, 'busy');

    const afterSwitch = page.sent.length;
    page.fromWebview({ command: 'newChat' });
    assert.ok(
        page.sent.slice(afterSwitch).some(m => m.command === 'busy' && m.busy === false),
        'busy is cleared as soon as the chat changes'
    );

    page.fromWebview({ command: 'sendMessage', text: 'second', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'receiveMessage' && m.text === 'Reply to: second'), 15000, 'second reply');

    // Wait past the first reply's completion: it must not appear in the new chat.
    await new Promise(resolve => setTimeout(resolve, 2000));
    const replies = messagesOf(page.sent.slice(afterSwitch), 'receiveMessage');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, 'Reply to: second');
});

test('history lists earlier chats, and opening one restores it and lets you continue', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'remember this', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(page.sent), 15000, 'first reply');
    const sessionId = [...server.sessions.keys()][0];

    page.fromWebview({ command: 'newChat' });
    page.fromWebview({ command: 'openHistory' });
    await waitFor(() => messagesOf(page.sent, 'history').length > 0, 5000, 'history');
    const items = messagesOf(page.sent, 'history').pop().items;
    assert.ok(items.some(item => item.id === sessionId), 'the earlier chat is listed');

    const before = page.sent.length;
    page.fromWebview({ command: 'openSession', sessionId });
    await waitFor(() => page.sent.slice(before).some(m => m.command === 'restore'), 5000, 'restore');
    const restore = page.sent.slice(before).find(m => m.command === 'restore');
    assert.deepEqual(restore.messages, [
        { role: 'user', text: 'remember this' },
        { role: 'assistant', text: 'Reply to: remember this', steps: [{ type: 'thinking', text: 'Thinking about it' }] }
    ]);

    page.fromWebview({ command: 'sendMessage', text: 'and then this', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'receiveMessage' && m.text === 'Reply to: and then this'), 15000, 'continued reply');
    const texts = server.sessions.get(sessionId).messages.filter(m => m.type === 'user').map(m => m.text);
    assert.deepEqual(texts, ['remember this', 'and then this'], 'the reply continued the same OpenCode session');
});

test('a failed run names the model and says what to check', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'hi', modelId: 'opencode/broken' });
    await waitFor(() => page.sent.some(m => m.command === 'error'), 15000, 'error');
    const error = page.sent.find(m => m.command === 'error').text;
    assert.match(error, /opencode\/broken/);
    assert.match(error, /could not get a reply/);
});

test('the saved password is used, and a wrong one is reported clearly', async () => {
    const page = await connectedView();
    assert.ok(messagesOf(page.sent, 'modelList').length > 0);
    assert.ok(!page.sent.some(m => m.command === 'error'), 'no error with the saved password');

    await stub.secrets.store('opencode-chat-ui.serverPassword', 'wrong-password');
    const other = attach(createProvider());
    other.fromWebview({ command: 'ready' });
    await waitFor(() => other.sent.some(m => m.command === 'error'), 15000, 'auth error');
    assert.match(other.sent.find(m => m.command === 'error').text, /rejected the password/);
});

test('the send timeout comes from the setting', async () => {
    server.options.promptDelayMs = 2500;
    stub.state.config.sendTimeoutSeconds = 1;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'slow', modelId: 'opencode/m1' });
    await waitFor(() => page.sent.some(m => m.command === 'error'), 15000, 'timeout error');
    assert.match(page.sent.find(m => m.command === 'error').text, /Timed out/);
});

test('a longer send timeout lets a slow send succeed', async () => {
    server.options.promptDelayMs = 2500;
    stub.state.config.sendTimeoutSeconds = 10;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'slow but fine', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(page.sent), 20000, 'reply');
    assert.equal(lastReply(page.sent).text, 'Reply to: slow but fine');
    assert.ok(!page.sent.some(m => m.command === 'error'));
});

test('links from replies open only for web and mail addresses', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'openLink', href: 'https://example.com/a' });
    page.fromWebview({ command: 'openLink', href: 'mailto:someone@example.com' });
    page.fromWebview({ command: 'openLink', href: 'javascript:alert(1)' });
    page.fromWebview({ command: 'openLink', href: 'file:///etc/passwd' });
    page.fromWebview({ command: 'openLink', href: 'not a url' });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(stub.state.opened, ['https://example.com/a', 'mailto:someone@example.com']);
});

test('with Ollama running, only the Ollama models it has installed are listed', async () => {
    const ollama = await startFakeOllama(['qwen3-coder:30b']);
    try {
        stub.state.config.ollamaUrl = ollama.url;
        const page = await connectedView();
        const ids = messagesOf(page.sent, 'modelList').pop().models.map(model => model.id);
        assert.ok(ids.includes('ollama/qwen3-coder:30b'), 'an installed Ollama model is listed');
        assert.ok(!ids.includes('ollama/gemma4:12b'), 'an Ollama model that is not installed is hidden');
        assert.ok(ids.includes('opencode/m1'), 'models from other providers are unaffected');
    } finally {
        await ollama.close();
    }
});

test('a tool call is reported as running, then completed, with its name', async () => {
    server.options.toolCall = true;
    server.options.replyDelayMs = 2500; // long enough for the progress polling to see the "running" state
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'list files', modelId: 'opencode/m1' });

    await waitFor(() => messagesOf(page.sent, 'progress').some(p => p.steps.some(t => t.status === 'running')), 10000, 'running tool');
    await waitFor(() => lastReply(page.sent), 15000, 'reply');

    const statuses = messagesOf(page.sent, 'progress').flatMap(p => p.steps.filter(t => t.type === 'tool').map(t => `${t.name}:${t.status}`));
    assert.ok(statuses.includes('bash:running'), 'the tool was shown as running');
    assert.ok(statuses.includes('bash:completed'), 'and later as completed');
    assert.ok(statuses.indexOf('bash:running') < statuses.lastIndexOf('bash:completed'));
    assert.equal(lastReply(page.sent).text, 'Reply to: list files');
});

test('the reload button reloads OpenCode config and sends the model list again', async () => {
    const page = await connectedView();
    const listsBefore = messagesOf(page.sent, 'modelList').length;

    page.fromWebview({ command: 'refresh' });
    await waitFor(() => messagesOf(page.sent, 'modelList').length > listsBefore, 10000, 'second model list');

    assert.ok(server.requests.some(r => r.method === 'POST' && r.path === '/api/location/reload'), 'the config reload was requested');
    assert.ok(messagesOf(page.sent, 'modelList').pop().models.length > 0);
});

test('a model list that loads after startup is waited for, not cut short', async () => {
    const slow = await startFakeOpenCode({ modelsLoadAfterMs: 2500 });
    try {
        stub.state.config.serverUrl = slow.url;
        const page = await connectedView();
        const first = messagesOf(page.sent, 'modelList')[0];
        assert.ok(first.models.length > 0, 'the first list sent already has the models');
        assert.ok(first.models.some(model => model.id === 'opencode/m1'));
    } finally {
        await slow.close();
    }
});

test('an unreachable server explains how to start OpenCode', async () => {
    const gone = await startFakeOpenCode();
    const url = gone.url;
    await gone.close();
    stub.state.config.serverUrl = url;

    const provider = createProvider();
    const page = attach(provider);
    page.fromWebview({ command: 'ready' });
    await waitFor(() => page.sent.some(m => m.command === 'error'), 10000, 'error');

    const error = page.sent.find(m => m.command === 'error').text;
    assert.match(error, /Cannot reach OpenCode/);
    assert.match(error, /opencode serve/);
    assert.deepEqual(messagesOf(page.sent, 'modelList').pop().models, []);
});

test('reopening the sidebar restores the chat and its busy state', async () => {
    const provider = createProvider();
    const first = attach(provider);
    first.fromWebview({ command: 'ready' });
    await waitFor(() => first.sent.some(m => m.command === 'modelList'), 15000, 'model list');
    first.fromWebview({ command: 'sendMessage', text: 'keep this', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(first.sent), 15000, 'reply');

    // VS Code creates a new webview when the sidebar is shown again.
    const reopened = attach(provider);
    const restore = reopened.sent.find(m => m.command === 'restore');
    assert.ok(restore, 'the transcript is sent to the new webview');
    assert.deepEqual(restore.messages, [
        { role: 'user', text: 'keep this' },
        { role: 'assistant', text: 'Reply to: keep this', steps: [{ type: 'thinking', text: 'Thinking about it' }] }
    ]);
    assert.equal(reopened.sent.find(m => m.command === 'busy').busy, false);
});

const lastStats = sent => messagesOf(sent, 'stats').pop();

test('after a reply, the header shows the session totals and how full the context is', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'count these', modelId: 'opencode/m1' });
    await waitFor(() => lastStats(page.sent) && lastStats(page.sent).summary, 15000, 'stats');

    // One reply: 1000 input, 50 output, 200 cache read, one cent; context = 1250 of a 32000 window.
    assert.equal(lastStats(page.sent).summary, '1.0k in · 50 out · 200 cached · $0.01 · context 4%');
    assert.match(lastStats(page.sent).detail, /of 32\.0k tokens/);
});

test('a model whose context window is unknown shows the totals without a percentage', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'no limit here', modelId: 'opencode/nolimit' });
    await waitFor(() => lastStats(page.sent) && lastStats(page.sent).summary, 15000, 'stats');

    assert.equal(lastStats(page.sent).summary, '1.0k in · 50 out · 200 cached · $0.01');
    assert.doesNotMatch(lastStats(page.sent).summary, /context/);
});

test('opening an earlier chat shows its totals, and starting a new chat clears them', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'first chat', modelId: 'opencode/m1' });
    await waitFor(() => lastStats(page.sent) && lastStats(page.sent).summary, 15000, 'stats');
    const sessionId = [...server.sessions.keys()][0];

    page.fromWebview({ command: 'newChat' });
    assert.equal(lastStats(page.sent).summary, '', 'a new chat has no totals to show');

    page.fromWebview({ command: 'openSession', sessionId });
    await waitFor(() => lastStats(page.sent).summary, 5000, 'restored stats');
    assert.equal(lastStats(page.sent).summary, '1.0k in · 50 out · 200 cached · $0.01 · context 4%');
});

test('a second reply adds to the session totals', async () => {
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'one', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(page.sent), 15000, 'first reply');
    await waitFor(() => lastStats(page.sent) && lastStats(page.sent).summary, 5000, 'first stats');

    page.fromWebview({ command: 'sendMessage', text: 'two', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(page.sent).text === 'Reply to: two', 15000, 'second reply');
    await waitFor(() => lastStats(page.sent).summary.includes('$0.02'), 5000, 'second stats');

    // Totals cover both replies; the context figure comes from the second reply alone (2000 + 200 + 50 + 30 = 2280).
    assert.equal(lastStats(page.sent).summary, '3.0k in · 100 out · 400 cached · $0.02 · context 7%');
});

const lastPermissions = sent => messagesOf(sent, 'permissions').pop();

test('a permission request is shown, the reply waits for it, and allowing it finishes the reply', async () => {
    server.options.askPermission = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'run it', modelId: 'opencode/m1' });
    await waitFor(() => lastPermissions(page.sent) && lastPermissions(page.sent).requests.length === 1, 10000, 'permission request');

    const request = lastPermissions(page.sent).requests[0];
    assert.equal(request.action, 'bash');
    assert.deepEqual(request.resources, ['ls -la']);

    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(lastReply(page.sent), undefined, 'the reply has not finished while the request is unanswered');

    page.fromWebview({ command: 'replyPermission', requestId: request.id, decision: 'once' });
    await waitFor(() => lastReply(page.sent), 10000, 'reply after allowing');
    assert.equal(lastReply(page.sent).text, 'Reply to: run it');
    assert.equal(lastPermissions(page.sent).requests.length, 0, 'the banner is cleared');
    assert.equal(server.requests.filter(r => r.path.endsWith('/reply') && r.method === 'POST').length, 1);
});

test('denying a permission request finishes the reply as denied', async () => {
    server.options.askPermission = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'delete it', modelId: 'opencode/m1' });
    await waitFor(() => lastPermissions(page.sent) && lastPermissions(page.sent).requests.length === 1, 10000, 'permission request');

    page.fromWebview({ command: 'replyPermission', requestId: lastPermissions(page.sent).requests[0].id, decision: 'reject' });
    await waitFor(() => lastReply(page.sent), 10000, 'denied reply');
    assert.equal(lastReply(page.sent).text, 'Denied: delete it');
});

test('answers for requests that are not in this chat are ignored', async () => {
    server.options.askPermission = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'run it', modelId: 'opencode/m1' });
    await waitFor(() => lastPermissions(page.sent) && lastPermissions(page.sent).requests.length === 1, 10000, 'permission request');

    page.fromWebview({ command: 'replyPermission', requestId: 'per_not_real', decision: 'once' });
    page.fromWebview({ command: 'replyPermission', requestId: lastPermissions(page.sent).requests[0].id, decision: 'maybe' });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(server.requests.filter(r => r.method === 'POST' && r.path.includes('/permission/')).length, 0, 'nothing was sent to OpenCode');

    // Clean up: answer the real request so the run ends.
    page.fromWebview({ command: 'replyPermission', requestId: lastPermissions(page.sent).requests[0].id, decision: 'once' });
    await waitFor(() => lastReply(page.sent), 10000, 'reply');
});

test('a new chat works in the folder open in VS Code, not the folder the server was started in', async () => {
    stub.state.folder = '/Users/someone/projects/other-folder';
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'where am I', modelId: 'opencode/m1' });
    await waitFor(() => lastReply(page.sent), 15000, 'reply');

    const session = [...server.sessions.values()][0];
    assert.equal(session.info.location.directory, '/Users/someone/projects/other-folder');
});

const lastForms = sent => messagesOf(sent, 'forms').pop();

test('a question is shown, the reply waits for the answers, and the answers reach OpenCode', async () => {
    server.options.askQuestion = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'ask me', modelId: 'opencode/m1' });
    await waitFor(() => lastForms(page.sent) && lastForms(page.sent).forms.length === 1, 10000, 'question');

    const form = lastForms(page.sent).forms[0];
    assert.equal(form.title, 'Quick questions');
    assert.deepEqual(form.fields.map(field => field.key), ['name', 'count', 'agree', 'reason']);

    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(lastReply(page.sent), undefined, 'the reply waits for the answers');

    page.fromWebview({ command: 'replyForm', formId: form.id, answer: { name: 'Ada', count: 3, agree: true } });
    await waitFor(() => lastReply(page.sent), 10000, 'reply after answers');
    assert.equal(lastReply(page.sent).text, 'Answered: {"name":"Ada","count":3,"agree":true}');
    assert.equal(lastForms(page.sent).forms.length, 0, 'the question is removed once answered');
});

test('answers with keys the question does not ask for are dropped before they reach OpenCode', async () => {
    server.options.askQuestion = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'ask me', modelId: 'opencode/m1' });
    await waitFor(() => lastForms(page.sent) && lastForms(page.sent).forms.length === 1, 10000, 'question');
    const formId = lastForms(page.sent).forms[0].id;

    // "admin" is not a field of the question, so it is removed. "name" is required, so OpenCode rejects the answer.
    page.fromWebview({ command: 'replyForm', formId, answer: { admin: true, count: 2 } });
    await waitFor(() => page.sent.some(m => m.command === 'error'), 10000, 'rejection');

    const sentAnswer = server.requests.filter(r => r.path.endsWith('/reply') && r.method === 'POST');
    assert.equal(sentAnswer.length, 1, 'the answer was sent once');
    assert.match(page.sent.find(m => m.command === 'error').text, /does not match the question/);
    assert.equal(lastForms(page.sent).forms.length, 1, 'the question stays open for another try');

    page.fromWebview({ command: 'replyForm', formId, answer: { name: 'Ada' } });
    await waitFor(() => lastReply(page.sent), 10000, 'reply');
});

test('cancelling a question ends the reply without an answer', async () => {
    server.options.askQuestion = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'ask me', modelId: 'opencode/m1' });
    await waitFor(() => lastForms(page.sent) && lastForms(page.sent).forms.length === 1, 10000, 'question');

    page.fromWebview({ command: 'cancelForm', formId: lastForms(page.sent).forms[0].id });
    await waitFor(() => lastReply(page.sent), 10000, 'reply after cancel');
    assert.equal(lastReply(page.sent).text, 'No answer given.');
});

test('answers and cancellations for questions that are not in this chat are ignored', async () => {
    server.options.askQuestion = true;
    const page = await connectedView();
    page.fromWebview({ command: 'sendMessage', text: 'ask me', modelId: 'opencode/m1' });
    await waitFor(() => lastForms(page.sent) && lastForms(page.sent).forms.length === 1, 10000, 'question');
    const formId = lastForms(page.sent).forms[0].id;

    page.fromWebview({ command: 'replyForm', formId: 'frm_not_real', answer: { name: 'x' } });
    page.fromWebview({ command: 'cancelForm', formId: 'frm_not_real' });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(server.requests.filter(r => r.method !== 'GET' && r.path.includes('/form/')).length, 0, 'nothing was sent to OpenCode');
    assert.equal(lastForms(page.sent).forms.length, 1);

    page.fromWebview({ command: 'replyForm', formId, answer: { name: 'Ada' } });
    await waitFor(() => lastReply(page.sent), 10000, 'reply');
});
