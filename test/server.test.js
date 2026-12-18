const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');
const { waitFor } = require('./helpers/webview');

stub.install();
const { OpenCodeServer } = require(path.join(__dirname, '..', 'extension', 'out', 'server.js'));
const { OpenCodeClient } = require(path.join(__dirname, '..', 'extension', 'out', 'openCodeClient.js'));

const FAKE_OPENCODE = path.join(__dirname, 'helpers', 'fake-opencode-bin.js');
const PASSWORD_KEY = 'opencode-chat-ui.serverPassword';

let opencode; // the OpenCodeServer under test
let other; // a fake server started by the test itself
const originalPath = process.env.PATH;

beforeEach(() => {
    stub.reset();
    delete process.env.FAKE_OPENCODE_MODE;
});

afterEach(async () => {
    opencode?.dispose();
    opencode = undefined;
    await other?.close();
    other = undefined;
    delete process.env.FAKE_OPENCODE_MODE;
    process.env.PATH = originalPath;
});

async function freePort() {
    return new Promise(resolve => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

/** True while something accepts connections on the port. */
function isOpen(port) {
    return new Promise(resolve => {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('error', () => resolve(false));
    });
}

function configure(port, extra = {}) {
    stub.state.config = { serverUrl: `http://127.0.0.1:${port}`, opencodePath: FAKE_OPENCODE, ...extra };
}

const clientFor = (port, password) => new OpenCodeClient(`http://127.0.0.1:${port}`, password);

test('starts OpenCode with a new password, saves it, and the chat can connect', async () => {
    const port = await freePort();
    configure(port);
    opencode = new OpenCodeServer(stub.secrets);

    assert.equal(await opencode.start(), 'started');
    assert.equal(opencode.running, true);

    const saved = await stub.secrets.get(PASSWORD_KEY);
    assert.ok(saved && saved.length >= 20, 'a random password was saved');
    assert.ok((await clientFor(port, saved).listModels()).length > 0, 'the saved password works');
    await assert.rejects(clientFor(port, 'not-the-password').listModels(), /rejected the password/);

    const log = stub.state.output.join('');
    assert.ok(log.includes(`serve --hostname 127.0.0.1 --port ${port}`), 'the command is logged');
    assert.ok(!log.includes(saved), 'the password is not written to the output');
});

test('uses the password that is already saved', async () => {
    const port = await freePort();
    configure(port);
    await stub.secrets.store(PASSWORD_KEY, 'my-own-password');
    opencode = new OpenCodeServer(stub.secrets);

    await opencode.start();

    assert.equal(await stub.secrets.get(PASSWORD_KEY), 'my-own-password');
    assert.ok((await clientFor(port, 'my-own-password').listModels()).length > 0);
});

test('stopping ends the server, and only one this extension started', async () => {
    const port = await freePort();
    configure(port);
    opencode = new OpenCodeServer(stub.secrets);
    assert.equal(opencode.stop(), false, 'nothing to stop yet');

    await opencode.start();
    assert.equal(await isOpen(port), true);

    assert.equal(opencode.stop(), true);
    assert.equal(opencode.running, false);
    await waitFor(async () => !(await isOpen(port)), 10000, 'the server to stop listening');
});

test('disposing the extension stops the server', async () => {
    const port = await freePort();
    configure(port);
    opencode = new OpenCodeServer(stub.secrets);
    await opencode.start();

    opencode.dispose();

    await waitFor(async () => !(await isOpen(port)), 10000, 'the server to stop listening');
});

test('does not start a second server when one is already running at the address', async () => {
    const port = await freePort();
    other = await startFakeOpenCode({ port });
    configure(port);
    opencode = new OpenCodeServer(stub.secrets);

    assert.equal(await opencode.start(), 'already-running');
    assert.equal(opencode.running, false, 'it did not start one of its own');
    assert.equal(await stub.secrets.get(PASSWORD_KEY), undefined, 'and saved no password');
    assert.equal(stub.state.output.join(''), '', 'and ran nothing');
});

test('a program that cannot be found is explained, with the setting to fix it', async () => {
    const port = await freePort();
    configure(port, { opencodePath: '/no/such/opencode' });
    opencode = new OpenCodeServer(stub.secrets);

    await assert.rejects(opencode.start(), /Could not find "\/no\/such\/opencode".*opencode-chat-ui\.opencodePath/);
    assert.equal(opencode.running, false);
    assert.equal(await stub.secrets.get(PASSWORD_KEY), undefined, 'no password is saved for a server that never started');
});

test('the program name defaults to opencode on the PATH', async () => {
    const port = await freePort();
    configure(port, { opencodePath: '' });
    process.env.PATH = path.join(__dirname, 'no-such-folder'); // nothing named opencode can be found
    opencode = new OpenCodeServer(stub.secrets);

    await assert.rejects(opencode.start(), /Could not find "opencode"/);
});

test('a server that exits straight away is reported with its exit code', async () => {
    const port = await freePort();
    configure(port);
    process.env.FAKE_OPENCODE_MODE = 'exit';
    opencode = new OpenCodeServer(stub.secrets);

    await assert.rejects(opencode.start(), /exited before it was ready \(code 3\)/);
    assert.equal(opencode.running, false);
    assert.ok(stub.state.output.join('').includes('something went wrong'), "the program's own message is in the output");
    assert.equal(await stub.secrets.get(PASSWORD_KEY), undefined);
});

test('a server that never starts listening is given up on and stopped', async () => {
    const port = await freePort();
    configure(port);
    process.env.FAKE_OPENCODE_MODE = 'hang';
    opencode = new OpenCodeServer(stub.secrets, 800);

    await assert.rejects(opencode.start(), /did not start listening on http:\/\/127\.0\.0\.1:\d+ within 1 seconds/);
    assert.equal(opencode.running, false);
});

test('only an address on this machine, with http and a port, can be started', async () => {
    opencode = new OpenCodeServer(stub.secrets);

    configure(4096, { serverUrl: 'http://example.com:4096' });
    await assert.rejects(opencode.start(), /points to this machine.*It points to http:\/\/example\.com:4096/);

    configure(4096, { serverUrl: 'https://127.0.0.1:4096' });
    await assert.rejects(opencode.start(), /http:\/\//);

    configure(4096, { serverUrl: 'http://127.0.0.1' });
    await assert.rejects(opencode.start(), /Add a port/);

    configure(4096, { serverUrl: 'not a url' });
    await assert.rejects(opencode.start(), /not a valid address/);

    assert.equal(stub.state.output.join(''), '', 'nothing was run');
});
