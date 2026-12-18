const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { createProvider, attach, loadPage, closeAllPages, waitFor } = require('./helpers/webview');

let server;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode();
    stub.state.config = { serverUrl: server.url, ollamaUrl: 'http://127.0.0.1:1' };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    closeAllPages();
    await server.close();
});

/** A page that is not connected to a provider: tests drive it with messages directly. */
function standalonePage() {
    const view = attach(createProvider());
    const page = loadPage(view, { connect: false });
    page.deliver({ command: 'modelList', models: [{ id: 'opencode/m1', name: 'Model One (opencode)' }] });
    return page;
}

/** A page wired to the real provider and fake server. */
async function connectedPage() {
    let page;
    // Everything the provider sends is delivered to the page, as VS Code does.
    const view = attach(createProvider(), message => page && page.deliver(message));
    page = loadPage(view, { connect: true });
    await waitFor(() => page.$('#model-search') && !page.$('#model-search').disabled, 15000, 'model list');
    return page;
}

test('the model picker lists the models from OpenCode', async () => {
    const page = await connectedPage();
    page.focus('#model-search');
    const names = page.$$('#model-list .model-item').map(el => el.textContent);
    assert.deepEqual(names, ['Model One (opencode)', 'No Limit (opencode)', 'Broken Model (opencode)']);
    assert.equal(page.$('#model-search').value, 'Model One (opencode)');
    assert.equal(page.$('#send-button').disabled, false);
});

test('typing and pressing Enter sends a message, and the reply appears', async () => {
    const page = await connectedPage();
    page.type('#message-input', 'hello from the page');
    page.press('#message-input', 'Enter');

    // The finished reply keeps its collapsed "Thinking" text in the same bubble, so match the answer part.
    await waitFor(() => page.$$('.message.assistant .answer').some(el => el.textContent.trim() === 'Reply to: hello from the page'), 15000, 'reply in the page');
    assert.equal(page.$$('.message.user .message-content').slice(-1)[0].textContent, 'hello from the page');
    assert.equal(page.$('.status'), null, 'the live bubble is gone once the reply is in');
});

test('History lists earlier chats and clicking one restores it in the page', async () => {
    const page = await connectedPage();
    page.type('#message-input', 'an earlier question');
    page.press('#message-input', 'Enter');
    await waitFor(() => page.$$('.message.assistant .answer').some(el => el.textContent.startsWith('Reply to:')), 15000, 'reply');

    page.click('#history-button');
    assert.ok(page.$('#history-drawer').classList.contains('open'));
    await waitFor(() => page.$$('#history-list .history-item').length > 0, 5000, 'history items');
    assert.match(page.$('.history-title').textContent, /an earlier question/);

    page.click('#history-list .history-item');
    assert.equal(page.$('#history-drawer').classList.contains('open'), false);
    await waitFor(() => page.$$('.message .message-content').some(el => el.textContent === 'an earlier question'), 5000, 'restored chat');
});

test('New chat during a reply re-enables Send', async () => {
    server.options.replyDelayMs = 1500;
    const page = await connectedPage();
    page.type('#message-input', 'slow question');
    page.press('#message-input', 'Enter');
    assert.equal(page.$('#send-button').disabled, true, 'Send is disabled while the reply is pending');

    page.deliver({ command: 'reset' });
    assert.equal(page.$('#send-button').disabled, false, 'Send is enabled after a new chat');
});

test('the live bubble shows the stage in words and keeps thinking after a failure', () => {
    const page = standalonePage();
    page.type('#message-input', 'question');
    page.click('#send-button');

    assert.match(page.$('.status').textContent, /waiting/i);
    page.deliver({ command: 'progress', started: true, steps: [], answer: '' });
    assert.match(page.$('.status').textContent, /Model is working/);
    page.deliver({ command: 'progress', started: true, steps: [{ type: 'thinking', text: 'Checking the figures' }], answer: '' });
    assert.equal(page.$('.steps').hidden, false);
    assert.equal(page.$('.steps').open, false, 'folded by default');
    assert.equal(page.$('.thinking-text').textContent, 'Checking the figures');

    page.deliver({ command: 'error', text: 'OpenCode could not get a reply from opencode/x (run failed).' });
    assert.ok(page.$$('.thinking-text').some(el => el.textContent === 'Checking the figures'), 'thinking from the failed run is kept');
    assert.equal(page.$$('.message.error').length, 1);
    assert.equal(page.$('.status'), null);
});

test('restore and reset clear the busy state and the live bubble', () => {
    const page = standalonePage();
    page.type('#message-input', 'pending');
    page.click('#send-button');
    assert.equal(page.$('#send-button').disabled, true);

    page.deliver({ command: 'restore', messages: [{ role: 'user', text: 'old' }, { role: 'assistant', text: 'old reply' }] });
    assert.equal(page.$('.pending'), null);
    page.type('#message-input', 'again');
    assert.equal(page.$('#send-button').disabled, false, 'Send works after opening a chat');
});

test('the history drawer opens, filters, closes with Escape and with a click outside', () => {
    const page = standalonePage();
    const drawer = page.$('#history-drawer');
    page.click('#history-button');
    assert.ok(drawer.classList.contains('open'));
    assert.match(page.$('#history-list').textContent, /Loading/);

    page.deliver({ command: 'history', items: [
        { id: 'ses_1', title: 'Fix the login bug', updated: Date.now(), directory: '/Users/me/app' },
        { id: 'ses_2', title: 'Explain queues', updated: Date.now(), directory: '/Users/me/other' }
    ] });
    assert.equal(page.$$('#history-list .history-item').length, 2);
    assert.equal(page.$$('.history-meta')[0].textContent.includes('app'), true);

    page.type('#history-search', 'queue');
    assert.equal(page.$$('#history-list .history-item').length, 1);
    page.type('#history-search', 'nothing here');
    assert.match(page.$('#history-list').textContent, /No chats match/);
    page.type('#history-search', '');

    page.press('document', 'Escape');
    assert.equal(drawer.classList.contains('open'), false);
    page.click('#history-button');
    page.click('#history-backdrop');
    assert.equal(drawer.classList.contains('open'), false);
});

test('an empty history says so', () => {
    const page = standalonePage();
    page.click('#history-button');
    page.deliver({ command: 'history', items: [] });
    assert.match(page.$('#history-list').textContent, /No chats yet/);
});

test('dangerous HTML in a reply is removed, and never runs', () => {
    const page = standalonePage();
    page.deliver({ command: 'receiveMessage', text: '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>hello' });
    const content = page.$$('.message.assistant .message-content').slice(-1)[0];
    assert.equal(content.querySelector('[onerror]'), null, 'event handlers are stripped');
    assert.equal(content.querySelector('script'), null, 'scripts are stripped');
    assert.match(content.textContent, /hello/);
    assert.equal(page.window.pwned, undefined);
});

test('assistant replies are rendered as Markdown', () => {
    const page = standalonePage();
    const reply = [
        '### Licence choice',
        '',
        'It is **MIT**, with *no* extra terms.',
        '',
        '- Permissive',
        '- Simple',
        '',
        '| Licence | Fit |',
        '| --- | --- |',
        '| MIT | Ideal |',
        '',
        'Use `npm test` and see [the docs](https://example.com).'
    ].join('\n');
    page.deliver({ command: 'receiveMessage', text: reply });
    const content = page.$$('.message.assistant .message-content').slice(-1)[0];

    assert.equal(content.querySelector('h3').textContent, 'Licence choice');
    assert.equal(content.querySelector('strong').textContent, 'MIT');
    assert.equal(content.querySelector('em').textContent, 'no');
    assert.deepEqual([...content.querySelectorAll('li')].map(li => li.textContent), ['Permissive', 'Simple']);
    assert.equal(content.querySelector('table th').textContent, 'Licence');
    assert.equal(content.querySelector('table td').textContent, 'MIT');
    assert.equal(content.querySelector('code').textContent, 'npm test');
    assert.equal(content.querySelector('a').getAttribute('href'), 'https://example.com');
    assert.equal(content.textContent.includes('**MIT**'), false, 'no raw Markdown is left');
});

test('user messages are shown as plain text, not Markdown', () => {
    const page = standalonePage();
    page.type('#message-input', '**not bold**');
    page.click('#send-button');
    const content = page.$$('.message.user .message-content').slice(-1)[0];
    assert.equal(content.textContent, '**not bold**');
    assert.equal(content.querySelector('strong'), null);
});

test('clicking a link in a reply asks the extension to open it', () => {
    const page = standalonePage();
    page.deliver({ command: 'receiveMessage', text: 'See [the docs](https://example.com/docs)' });
    page.click('.message.assistant .message-content a');
    // Messages from the page are created in the page's own JavaScript realm, so compare fields.
    const request = page.fromPage.find(m => m.command === 'openLink');
    assert.ok(request, 'the page asked to open the link');
    assert.equal(request.href, 'https://example.com/docs');
});

test('a running tool call is shown with its status, and stays in the finished reply', () => {
    const page = standalonePage();
    page.type('#message-input', 'list the files');
    page.click('#send-button');

    page.deliver({ command: 'progress', started: true, steps: [{ type: 'tool', name: 'bash', status: 'running' }], answer: '' });
    assert.equal(page.$$('.tool-line').length, 1);
    assert.equal(page.$('.tool-line').textContent, '▸ bash (running)');
    assert.match(page.$('.status').textContent, /Running tools/);

    page.deliver({ command: 'receiveMessage', text: 'Here they are.' });
    assert.equal(page.$$('.tool-line').length, 1, 'the tool line stays in the finished reply');
});

test('the session line shows the totals, with the detail as a tooltip, and hides when empty', () => {
    const page = standalonePage();
    assert.equal(page.$('#session-stats').hidden, true, 'hidden until there are figures');

    page.deliver({ command: 'stats', summary: '1.0k in · 50 out · $0.01 · context 4%', detail: 'Context: 1.3k of 32.0k tokens.' });
    assert.equal(page.$('#session-stats').hidden, false);
    assert.equal(page.$('#session-stats').textContent, '1.0k in · 50 out · $0.01 · context 4%');
    assert.equal(page.$('#session-stats').title, 'Context: 1.3k of 32.0k tokens.');

    page.deliver({ command: 'stats', summary: '', detail: '' });
    assert.equal(page.$('#session-stats').hidden, true);
});

test('a permission request shows its action and resources as text, with three answers', () => {
    const page = standalonePage();
    assert.equal(page.$('#permission-banner').hidden, true);

    page.deliver({ command: 'permissions', requests: [
        { id: 'per_1', action: 'bash', resources: ['rm -rf <img src=x onerror=alert(1)>'] }
    ] });
    assert.equal(page.$('#permission-banner').hidden, false);
    assert.match(page.$('.permission-question').textContent, /wants to use bash/);
    assert.equal(page.$('.permission-resources').textContent, 'rm -rf <img src=x onerror=alert(1)>', 'resources are plain text');
    assert.equal(page.$('.permission-resources img'), null);
    assert.deepEqual(page.$$('.permission-button').map(b => b.textContent), ['Allow once', 'Always allow', 'Deny']);
});

test('clicking an answer sends it to the extension and stops the buttons being pressed twice', () => {
    const page = standalonePage();
    page.deliver({ command: 'permissions', requests: [{ id: 'per_7', action: 'bash', resources: ['ls'] }] });

    page.click('.permission-button[data-decision="always"]');
    const answer = page.fromPage.find(m => m.command === 'replyPermission');
    assert.equal(answer.requestId, 'per_7');
    assert.equal(answer.decision, 'always');
    assert.ok(page.$$('.permission-button').every(button => button.disabled));
});

test('the banner hides when there are no requests left', () => {
    const page = standalonePage();
    page.deliver({ command: 'permissions', requests: [{ id: 'per_2', action: 'bash', resources: ['pwd'] }] });
    page.deliver({ command: 'permissions', requests: [] });
    assert.equal(page.$('#permission-banner').hidden, true);
    assert.equal(page.$$('.permission-item').length, 0);
});

// ----- Model picker: search, keyboard and selection -----

function pickerModels() {
    return [
        { id: 'ollama/gemma4:12b', name: 'Gemma 4 12B (ollama)' },
        { id: 'openai/gpt-5.2', name: 'GPT-5.2 (openai)' },
        { id: 'anthropic/claude-opus-5', name: 'Claude Opus 5 (anthropic)' }
    ];
}

/** A page that has no models yet, as on startup. */
function emptyPage() {
    const view = attach(createProvider());
    return loadPage(view, { connect: false });
}

const pickerNames = page => page.$$('#model-list .model-item').map(el => el.textContent);

test('the model search is disabled until the models have loaded', () => {
    const page = emptyPage();
    assert.equal(page.$('#model-search').disabled, true);

    page.deliver({ command: 'modelList', models: pickerModels() });
    assert.equal(page.$('#model-search').disabled, false);
    assert.equal(page.$('#model-search').value, 'Gemma 4 12B (ollama)', 'the first model is chosen by default');
    assert.equal(page.$('#send-button').disabled, false);
});

test('focusing the search shows every model; typing filters them, every word must match', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });

    page.focus('#model-search');
    assert.equal(pickerNames(page).length, 3);

    page.type('#model-search', 'clau');
    assert.deepEqual(pickerNames(page), ['Claude Opus 5 (anthropic)']);

    page.type('#model-search', 'gpt 5');
    assert.deepEqual(pickerNames(page), ['GPT-5.2 (openai)']);

    page.type('#model-search', 'zzz');
    assert.match(page.$('#model-list').textContent, /No models match/);
});

test('arrow keys and Enter choose a model and tell the extension', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });

    page.focus('#model-search');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'Enter');

    assert.equal(page.$('#model-search').value, 'Claude Opus 5 (anthropic)');
    const choice = page.fromPage.find(m => m.command === 'selectModel');
    assert.ok(choice, 'the extension was told about the choice');
    assert.equal(choice.modelId, 'anthropic/claude-opus-5');
});

test('Enter on a filtered search chooses the first match', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });

    page.focus('#model-search');
    page.type('#model-search', 'openai');
    page.press('#model-search', 'Enter');
    assert.equal(page.$('#model-search').value, 'GPT-5.2 (openai)');
});

test('Escape closes the list and restores the current choice', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });

    page.focus('#model-search');
    page.type('#model-search', 'openai');
    page.press('#model-search', 'Escape');
    assert.equal(page.$('#model-search').value, 'Gemma 4 12B (ollama)');
    assert.equal(page.$('#model-list').hidden, true);
});

test('the message is sent with the model chosen in the picker', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });

    page.focus('#model-search');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'Enter');
    page.type('#message-input', 'hello');
    page.click('#send-button');

    const sent = page.fromPage.find(m => m.command === 'sendMessage');
    assert.equal(sent.modelId, 'anthropic/claude-opus-5');
    assert.equal(sent.text, 'hello');
});

test('a reload keeps the current choice while it is still listed, and falls back when it is not', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });
    page.focus('#model-search');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'ArrowDown');
    page.press('#model-search', 'Enter');

    page.deliver({ command: 'modelList', models: [...pickerModels()].reverse() });
    assert.equal(page.$('#model-search').value, 'Claude Opus 5 (anthropic)', 'still listed, so kept');

    page.deliver({ command: 'modelList', models: pickerModels().slice(0, 2) });
    assert.equal(page.$('#model-search').value, 'Gemma 4 12B (ollama)', 'no longer listed, so the first model is chosen');
});

test('an empty model list disables the search and Send', () => {
    const page = emptyPage();
    page.deliver({ command: 'modelList', models: pickerModels() });
    page.deliver({ command: 'modelList', models: [] });
    assert.equal(page.$('#model-search').disabled, true);
    assert.equal(page.$('#send-button').disabled, true);
    assert.equal(page.$('#model-search').placeholder, 'No models available');
});

test('the reload button asks the extension to reconnect and brings the models back', async () => {
    const page = await connectedPage();
    page.click('#refresh-button');
    assert.equal(page.$('#refresh-button').disabled, true, 'the button is disabled while reloading');

    await waitFor(() => server.requests.some(r => r.path === '/api/location/reload'), 10000, 'reload request');
    await waitFor(() => !page.$('#model-search').disabled && page.$('#model-search').value === 'Model One (opencode)', 10000, 'models back');
});

test('steps are folded into one line that shows the first line of the current step', () => {
    const page = standalonePage();
    page.type('#message-input', 'question');
    page.click('#send-button');

    const steps = [{ type: 'thinking', text: '**Reading the code**\nThen more detail' }];
    page.deliver({ command: 'progress', started: true, steps, answer: '' });
    assert.equal(page.$('.steps').open, false);
    assert.equal(page.$('.steps-preview').textContent, 'Reading the code');

    page.$('.steps').open = true; // the user expands it
    steps.push({ type: 'tool', name: 'bash', status: 'completed' }, { type: 'thinking', text: 'Checking <b>results</b>\nmore' });
    page.deliver({ command: 'progress', started: true, steps, answer: '' });
    assert.equal(page.$('.steps').open, true, 'an update does not close what the user opened');
    assert.equal(page.$('.steps-label').textContent, 'Thinking \u00B7 1 tool call');
    assert.equal(page.$('.steps-preview').textContent, 'Checking <b>results</b>', 'model text is shown as text');
    assert.equal(page.$('.steps b'), null);

    page.deliver({ command: 'receiveMessage', text: 'Final answer.' });
    assert.equal(page.$$('.steps').length, 1);
    assert.equal(page.$$('.answer').pop().textContent.trim(), 'Final answer.');
});

test('a restored reply shows the answer, with its steps folded', () => {
    const page = standalonePage();
    page.deliver({
        command: 'restore',
        messages: [
            { role: 'user', text: 'q' },
            { role: 'assistant', text: 'The answer.', steps: [{ type: 'thinking', text: 'Hmm' }] }
        ]
    });
    assert.equal(page.$('.steps').open, false);
    assert.equal(page.$('.answer').textContent.trim(), 'The answer.');
});

test('/mcp opens the MCP menu instead of being sent to the model, even while a reply runs', () => {
    const page = standalonePage();
    page.type('#message-input', 'a question');
    page.click('#send-button');
    const bubbles = page.$$('.message').length;

    page.type('#message-input', ' /mcp ');
    page.press('#message-input', 'Enter');

    assert.equal(page.fromPage.at(-1).command, 'manageMcp');
    assert.equal(page.$$('.message').length, bubbles, 'nothing was added to the chat');
    assert.equal(page.$('#message-input').value, '');
});
