const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const stub = require('./helpers/vscode-stub');
const { startFakeOpenCode } = require('./helpers/fake-opencode');

stub.install();
const { manageMcpServers, splitCommand } = require(path.join(__dirname, '..', 'extension', 'out', 'mcp.js'));

let server;
let project;
let userConfig;
const originalXdg = process.env.XDG_CONFIG_HOME;

beforeEach(async () => {
    stub.reset();
    server = await startFakeOpenCode();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    process.env.XDG_CONFIG_HOME = path.join(root, 'config'); // never touch the real user configuration
    userConfig = path.join(root, 'config', 'opencode', 'opencode.json');
    stub.state.folder = project;
    stub.state.config = { serverUrl: server.url };
    await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());
});

afterEach(async () => {
    await server.close();
    fs.rmSync(path.dirname(project), { recursive: true, force: true });
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
});

const run = () => manageMcpServers(stub.secrets, 10);
const addDocs = (status = 'connected', extra = {}) => server.mcp.servers.push({ name: 'docs', status: { status }, ...extra });
const statusOf = name => server.mcp.servers.find(s => s.name === name)?.status.status;
const texts = () => stub.state.messages.map(m => m[1]).join('\n');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('lists the servers with their status, for the open folder', async () => {
    addDocs('failed');
    server.mcp.servers[0].status.error = 'spawn failed';
    await run();
    assert.match(stub.state.menus[0].labels[0], /\$\(error\) docs/);
    assert.ok(stub.state.menus[0].labels.some(label => label.includes('Add server')));
    assert.ok(server.requests.some(r => r.path === '/api/mcp'));
});

test('a server can be disconnected, connected and reconnected', async () => {
    addDocs();
    stub.state.picks = ['docs', 'Disconnect'];
    await run();
    assert.equal(statusOf('docs'), 'disabled');

    stub.state.picks = ['docs', 'Connect'];
    await run();
    assert.equal(statusOf('docs'), 'connected');

    server.requests.length = 0;
    stub.state.picks = ['docs', 'Reconnect'];
    await run();
    assert.deepEqual(server.requests.filter(r => r.method === 'POST').map(r => r.path.split('/').pop()), ['disconnect', 'connect']);
});

test('signing in opens the browser and waits; signing out deletes the sign-in', async () => {
    addDocs('needs_auth', { integrationID: 'docs-oauth' });
    stub.state.picks = ['docs', 'Sign in'];
    await run();
    assert.deepEqual(stub.state.opened, ['https://auth.example.com/authorize']);
    assert.equal(server.mcp.credentials.length, 1);
    assert.match(texts(), /Signed in to docs-oauth/);

    server.mcp.pendingPolls = 0;
    stub.state.picks = ['docs', 'Sign in again'];
    await run();
    assert.equal(server.mcp.credentials.length, 1, 'the earlier sign-in is replaced, not added to');

    stub.state.picks = ['docs', 'Sign out'];
    await run();
    assert.equal(server.mcp.credentials.length, 0);
});

test('a code-based sign-in sends the pasted code', async () => {
    addDocs('needs_auth', { integrationID: 'docs-oauth' });
    server.mcp.mode = 'code';
    stub.state.picks = ['docs', 'Sign in'];
    stub.state.inputs = [' abc123 '];
    await run();
    assert.equal(server.mcp.code, 'abc123');
});

test('cancelling or failing a sign-in leaves no sign-in behind', async () => {
    addDocs('needs_auth', { integrationID: 'docs-oauth' });
    stub.state.cancelProgress = true;
    stub.state.picks = ['docs', 'Sign in'];
    await run();
    assert.equal(server.mcp.cancelled, true);

    stub.state.cancelProgress = false;
    server.mcp.pendingPolls = 0;
    server.mcp.outcome = 'failed';
    stub.state.picks = ['docs', 'Sign in'];
    await run();
    assert.match(texts(), /Sign-in failed: access denied/);
    assert.equal(server.mcp.credentials.length, 0);
});

test('a sign-in address that is not a web page is not opened', async () => {
    addDocs('needs_auth', { integrationID: 'docs-oauth' });
    server.mcp.url = 'file:///etc/passwd';
    stub.state.picks = ['docs', 'Sign in'];
    await run();
    assert.deepEqual(stub.state.opened, []);
    assert.equal(server.mcp.cancelled, true);
});

test('choosing a resource copies its address', async () => {
    addDocs();
    stub.state.picks = ['docs', 'resources', 'Readme'];
    await run();
    assert.equal(stub.state.clipboard, 'docs://readme');
});

test('an added server is connected and saved in the chosen configuration, keeping what was there', async () => {
    const file = path.join(project, 'opencode.json');
    fs.writeFileSync(file, JSON.stringify({ model: 'x', mcp: { servers: { old: { type: 'remote', url: 'https://old' } } } }));
    stub.state.picks = ['Add server', 'Local', 'This project'];
    stub.state.inputs = ['files', 'npx -y "some server" --root \'/a b\''];
    await run();

    const config = readJson(file);
    assert.equal(config.model, 'x');
    assert.ok(config.mcp.servers.old);
    assert.deepEqual(config.mcp.servers.files, { type: 'local', command: ['npx', '-y', 'some server', '--root', '/a b'] });
    assert.equal(statusOf('files'), 'connected');

    stub.state.picks = ['Add server', 'Remote', 'All my projects'];
    stub.state.inputs = ['web', 'https://example.com/mcp'];
    await run();
    assert.deepEqual(readJson(userConfig).mcp.servers.web, { type: 'remote', url: 'https://example.com/mcp' });
});

test('a configuration with comments is never rewritten', async () => {
    const file = path.join(project, 'opencode.jsonc');
    const original = '{\n  // keep me\n  "model": "x"\n}\n';
    fs.writeFileSync(file, original);
    stub.state.picks = ['Add server', 'Remote', 'This project'];
    stub.state.inputs = ['web', 'https://example.com/mcp'];
    await run();

    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(stub.state.shownFiles, [file]);
    assert.match(stub.state.clipboard, /"web"/);
});

test('removing asks first, then removes from OpenCode and the files', async () => {
    const file = path.join(project, 'opencode.json');
    fs.writeFileSync(file, JSON.stringify({ mcp: { servers: { docs: { type: 'remote', url: 'https://d' } } } }));
    addDocs();

    stub.state.picks = ['docs', 'Remove'];
    await run(); // the confirmation is dismissed
    assert.ok(statusOf('docs'));
    assert.ok(readJson(file).mcp.servers.docs);

    stub.state.warningChoice = 'Remove';
    stub.state.picks = ['docs', 'Remove'];
    await run();
    assert.equal(statusOf('docs'), undefined);
    assert.deepEqual(readJson(file).mcp.servers, {});
});

test('an unreachable OpenCode is explained', async () => {
    stub.state.config = { serverUrl: 'http://127.0.0.1:1' };
    await run();
    assert.match(texts(), /Could not list MCP servers. Cannot reach OpenCode/);
});

test('command lines keep quoted text together', () => {
    assert.deepEqual(splitCommand('a  b "c d" e="f g" \'\''), ['a', 'b', 'c d', 'e=f g', '']);
});
