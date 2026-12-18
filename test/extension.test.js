const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const stub = require('./helpers/vscode-stub');

stub.install();
const extension = require(path.join(__dirname, '..', 'extension', 'out', 'extension.js'));

const ROOT = path.resolve(__dirname, '..');

beforeEach(() => stub.reset());

/** Activates the extension with a context like VS Code's, and returns the subscriptions. */
function activate() {
    const context = {
        subscriptions: [],
        extensionUri: { fsPath: ROOT },
        secrets: stub.secrets
    };
    extension.activate(context);
    return context.subscriptions;
}

test('activation registers the view and its commands', () => {
    const subscriptions = activate();
    assert.equal(subscriptions.length, 8);
    for (const id of [
        'opencode-chat-ui.openChat',
        'opencode-chat-ui.newChat',
        'opencode-chat-ui.manageMcp',
        'opencode-chat-ui.startServer',
        'opencode-chat-ui.stopServer',
        'opencode-chat-ui.setServerPassword'
    ]) {
        assert.ok(stub.state.commands.has(id), `${id} is registered`);
    }
});

test('the Start Chat command focuses the chat view', async () => {
    activate();
    await stub.state.commands.get('opencode-chat-ui.openChat')();
    assert.deepEqual(stub.state.executed, ['opencode-chat-view.focus']);
});

test('the password command saves what the user types into secret storage', async () => {
    activate();
    stub.state.nextInput = 'typed-password';
    await stub.state.commands.get('opencode-chat-ui.setServerPassword')();

    assert.equal(await stub.secrets.get('opencode-chat-ui.serverPassword'), 'typed-password');
    assert.deepEqual(stub.state.messages.pop(), ['info', 'Password saved. Click reload in the chat to reconnect.']);
});

test('the password command with an empty value removes the saved password', async () => {
    await stub.secrets.store('opencode-chat-ui.serverPassword', 'old');
    activate();
    stub.state.nextInput = '';
    await stub.state.commands.get('opencode-chat-ui.setServerPassword')();

    assert.equal(await stub.secrets.get('opencode-chat-ui.serverPassword'), undefined);
    assert.deepEqual(stub.state.messages.pop(), ['info', 'Saved password removed.']);
});

test('cancelling the password prompt changes nothing', async () => {
    await stub.secrets.store('opencode-chat-ui.serverPassword', 'keep-me');
    activate();
    stub.state.nextInput = undefined; // Escape in the input box
    await stub.state.commands.get('opencode-chat-ui.setServerPassword')();

    assert.equal(await stub.secrets.get('opencode-chat-ui.serverPassword'), 'keep-me');
    assert.equal(stub.state.messages.length, 0);
});

test('saving a password for a remote server over plain HTTP shows a warning', async () => {
    stub.state.config.serverUrl = 'http://example.com:4096';
    activate();
    stub.state.nextInput = 'typed-password';
    await stub.state.commands.get('opencode-chat-ui.setServerPassword')();

    const [level, message] = stub.state.messages.pop();
    assert.equal(level, 'warning');
    assert.match(message, /plain HTTP/);
    assert.equal(await stub.secrets.get('opencode-chat-ui.serverPassword'), 'typed-password', 'it is still saved');
});

test('Start Server runs OpenCode from the configured path, and Stop Server stops it', async () => {
    const net = require('node:net');
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    stub.state.config = {
        serverUrl: `http://127.0.0.1:${port}`,
        ollamaUrl: 'http://127.0.0.1:1',
        opencodePath: path.join(__dirname, 'helpers', 'fake-opencode-bin.js')
    };
    const subscriptions = activate();
    try {
        await stub.state.commands.get('opencode-chat-ui.startServer')();
        assert.deepEqual(stub.state.messages.pop(), ['info', 'OpenCode is running.']);
        assert.ok(stub.state.output.join('').includes(`--port ${port}`));

        await stub.state.commands.get('opencode-chat-ui.stopServer')();
        assert.deepEqual(stub.state.messages.pop(), ['info', 'OpenCode stopped.']);

        await stub.state.commands.get('opencode-chat-ui.stopServer')();
        assert.match(stub.state.messages.pop()[1], /did not start an OpenCode server/);
    } finally {
        for (const subscription of subscriptions) {
            subscription.dispose();
        }
    }
});

test('Start Server shows the reason when OpenCode cannot be started', async () => {
    // A port nothing listens on: the usual 4096 may have a real OpenCode on it.
    const probe = require('node:net').createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    stub.state.config = { serverUrl: `http://127.0.0.1:${port}`, opencodePath: '/no/such/opencode' };
    activate();

    await stub.state.commands.get('opencode-chat-ui.startServer')();

    const [kind, text] = stub.state.messages.pop();
    assert.equal(kind, 'error');
    assert.match(text, /opencode-chat-ui\.opencodePath/);
});
