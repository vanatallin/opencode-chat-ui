const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startFakeOpenCode, sleep } = require('./helpers/fake-opencode');

const { OpenCodeClient } = require(path.join(__dirname, '..', 'extension', 'out', 'openCodeClient.js'));

let server;

beforeEach(async () => {
    server = await startFakeOpenCode();
});

afterEach(async () => {
    await server.close();
});

const MODEL = { providerID: 'opencode', id: 'm1' };

/** Starts a reply and returns what waitForReply needs. */
async function startReply(client, text = 'hi') {
    const sessionId = await client.createSession('t');
    await client.setModel(sessionId, MODEL);
    const userMessageId = await client.sendPrompt(sessionId, text);
    return { sessionId, userMessageId };
}

test('one slow progress check does not abort a reply that is still running', async () => {
    // Any request may take 300 ms; the first message list takes 800 ms, as on a busy server.
    const client = new OpenCodeClient(server.url, server.password(), 60_000, 300);
    const { sessionId, userMessageId } = await startReply(client);
    server.options.messageDelayOnceMs = 800;

    const reply = await client.waitForReply(sessionId, userMessageId, 'opencode/m1');
    assert.equal(reply, 'Reply to: hi');
});

test('a reply that is silent for longer than the limit is still waited for while OpenCode says it is running', async () => {
    server.options.replyDelayMs = 3000;
    const client = new OpenCodeClient(server.url, server.password());
    const { sessionId, userMessageId } = await startReply(client);

    // The limit is 1.2 seconds, but the reply takes 3.
    const reply = await client.waitForReply(sessionId, userMessageId, 'opencode/m1', undefined, undefined, undefined, undefined, 1200);
    assert.equal(reply, 'Reply to: hi');
});

test('waiting ends with a timeout when nothing arrives and OpenCode reports no running reply', async () => {
    const client = new OpenCodeClient(server.url, server.password());
    const { sessionId } = await startReply(client);
    await sleep(800); // let the real reply finish, so the session is no longer running

    await assert.rejects(
        client.waitForReply(sessionId, 'msg_that_never_comes', 'opencode/m1', undefined, undefined, undefined, undefined, 1200),
        /Timed out waiting for OpenCode to reply/
    );
});

test('a failing "is it running" check does not end the wait', async () => {
    server.options.replyDelayMs = 2500;
    server.options.activeFails = true;
    const client = new OpenCodeClient(server.url, server.password());
    const { sessionId, userMessageId } = await startReply(client);

    const reply = await client.waitForReply(sessionId, userMessageId, 'opencode/m1', undefined, undefined, undefined, undefined, 1200);
    assert.equal(reply, 'Reply to: hi');
});

test('a server that is gone is reported at once, not retried until the limit', async () => {
    const client = new OpenCodeClient(server.url, server.password());
    const { sessionId, userMessageId } = await startReply(client);
    server.options.replyDelayMs = 60_000;
    await server.close();

    const started = Date.now();
    await assert.rejects(
        client.waitForReply(sessionId, userMessageId, 'opencode/m1'),
        /Cannot reach OpenCode/
    );
    assert.ok(Date.now() - started < 5000, 'it did not wait out the time limit');
    server = await startFakeOpenCode(); // so afterEach has something to close
});
