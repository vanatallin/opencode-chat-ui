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

test('activation registers the view and the three commands', () => {
    const subscriptions = activate();
    assert.equal(subscriptions.length, 4);
    for (const id of [
        'opencode-chat-ui.openChat',
        'opencode-chat-ui.newChat',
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
