const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const stub = require('./helpers/vscode-stub');

stub.install();
const settings = require(path.join(__dirname, '..', 'extension', 'out', 'settings.js'));
const { toTranscript } = require(path.join(__dirname, '..', 'extension', 'out', 'openCodeClient.js'));
const { normalizeOllamaName } = require(path.join(__dirname, '..', 'extension', 'out', 'ollama.js'));

beforeEach(() => stub.reset());

test('loopback addresses are recognised as local', () => {
    assert.equal(settings.isLoopbackUrl('http://127.0.0.1:4096'), true);
    assert.equal(settings.isLoopbackUrl('http://localhost:4096'), true);
    assert.equal(settings.isLoopbackUrl('http://[::1]:4096'), true);
    assert.equal(settings.isLoopbackUrl('http://example.com:4096'), false);
    assert.equal(settings.isLoopbackUrl('https://192.168.1.20:4096'), false);
});

test('send timeout is clamped between 1 second and 1 hour, defaulting to 60 seconds', () => {
    assert.equal(settings.readSettings().sendTimeoutSeconds, 60);
    stub.state.config.sendTimeoutSeconds = 0;
    assert.equal(settings.readSettings().sendTimeoutSeconds, 1);
    stub.state.config.sendTimeoutSeconds = 99999;
    assert.equal(settings.readSettings().sendTimeoutSeconds, 3600);
    stub.state.config.sendTimeoutSeconds = 120;
    assert.equal(settings.readSettings().sendTimeoutSeconds, 120);
});

test('reply timeout is clamped between 1 and 240 minutes, defaulting to 10', () => {
    assert.equal(settings.readSettings().replyTimeoutMinutes, 10);
    stub.state.config.replyTimeoutMinutes = 0;
    assert.equal(settings.readSettings().replyTimeoutMinutes, 1);
    stub.state.config.replyTimeoutMinutes = 99999;
    assert.equal(settings.readSettings().replyTimeoutMinutes, 240);
});

test('the opencode program defaults to "opencode" and ignores surrounding spaces', () => {
    assert.equal(settings.readSettings().opencodePath, 'opencode');
    stub.state.config.opencodePath = '   ';
    assert.equal(settings.readSettings().opencodePath, 'opencode');
    stub.state.config.opencodePath = '  /opt/opencode/bin/opencode ';
    assert.equal(settings.readSettings().opencodePath, '/opt/opencode/bin/opencode');
});

test('password comes from the saved secret first, then the deprecated setting, then the environment', async () => {
    assert.equal(await settings.resolvePassword(stub.secrets), '');

    process.env.OPENCODE_SERVER_PASSWORD = 'from-env';
    assert.equal(await settings.resolvePassword(stub.secrets), 'from-env');

    stub.state.config.serverPassword = 'from-setting';
    assert.equal(await settings.resolvePassword(stub.secrets), 'from-setting');

    await stub.secrets.store(settings.PASSWORD_SECRET_KEY, 'saved');
    assert.equal(await settings.resolvePassword(stub.secrets), 'saved');
});

test('saving a password stores it in secret storage; an empty value removes it', async () => {
    assert.equal(await settings.savePassword(stub.secrets, 'abc'), undefined);
    assert.equal(await stub.secrets.get(settings.PASSWORD_SECRET_KEY), 'abc');

    assert.equal(await settings.savePassword(stub.secrets, ''), undefined);
    assert.equal(await stub.secrets.get(settings.PASSWORD_SECRET_KEY), undefined);
});

test('saving a password warns when a remote server would receive it over plain HTTP', async () => {
    stub.state.config.serverUrl = 'http://example.com:4096';
    const warning = await settings.savePassword(stub.secrets, 'abc');
    assert.match(warning, /plain HTTP/);

    stub.state.config.serverUrl = 'https://example.com:4096';
    assert.equal(await settings.savePassword(stub.secrets, 'abc'), undefined);

    stub.state.config.serverUrl = 'http://127.0.0.1:4096';
    assert.equal(await settings.savePassword(stub.secrets, 'abc'), undefined);
});

test('toTranscript keeps user and assistant text and skips other messages', () => {
    const transcript = toTranscript([
        { id: '1', type: 'user', text: 'hello' },
        { id: '2', type: 'model-switched' },
        { id: '3', type: 'assistant', content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: 'hi there' }] },
        { id: '4', type: 'idle', outcome: 'succeeded' },
        { id: '5', type: 'user', payload: { text: 'second' } }
    ]);
    assert.deepEqual(transcript, [
        { role: 'user', text: 'hello' },
        { role: 'assistant', text: 'hi there', steps: [{ type: 'thinking', text: 'hmm' }] },
        { role: 'user', text: 'second' }
    ]);
});

test('Ollama names without a tag are treated as :latest', () => {
    assert.equal(normalizeOllamaName('llama3'), 'llama3:latest');
    assert.equal(normalizeOllamaName('qwen3-coder:30b'), 'qwen3-coder:30b');
});

test('toTranscript makes one reply from several assistant messages, keeping only the final text as the answer', () => {
    const say = (type, text) => ({ type, text });
    const assistant = (...content) => ({ id: 'a', type: 'assistant', content });
    const tool = { type: 'tool', name: 'bash', state: { status: 'completed' } };

    const [, reply] = toTranscript([
        { id: 'u', type: 'user', text: 'q' },
        assistant(say('reasoning', 'think'), say('text', 'Let me look.'), tool),
        assistant(say('text', 'It is fine.'))
    ]);
    assert.equal(reply.text, 'It is fine.');
    assert.deepEqual(reply.steps.map(step => step.type), ['thinking', 'note', 'tool']);

    // The model answered and then used one more tool: the answer must still be shown.
    const [ended] = toTranscript([assistant(say('text', 'Done: 4.'), tool)]);
    assert.equal(ended.text, 'Done: 4.');
    assert.deepEqual(ended.steps.map(step => step.type), ['tool']);
});
