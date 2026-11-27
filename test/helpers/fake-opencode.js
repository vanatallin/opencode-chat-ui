// A small fake of the OpenCode v2 HTTP API, covering the routes the extension uses.
const http = require('http');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Starts a fake OpenCode server on a random local port.
 * `options` can be changed while the server runs:
 *   password        expected basic-auth password
 *   promptDelayMs   how long the server takes to accept a message
 *   replyDelayMs    how long a reply takes after it is accepted
 */
async function startFakeOpenCode(options = {}) {
    const opts = { password: 'test-pass', promptDelayMs: 0, replyDelayMs: 300, modelsLoadAfterMs: 0, askPermission: false, ...options };
    // Until this time the model list is empty, as when OpenCode is still loading its providers.
    const modelsReadyAt = Date.now() + opts.modelsLoadAfterMs;
    const sessions = new Map(); // id -> { info, model, messages (oldest first) }
    const models = [
        { id: 'm1', providerID: 'opencode', name: 'Model One', type: 'chat', limit: { context: 32000, output: 4096 } },
        { id: 'nolimit', providerID: 'opencode', name: 'No Limit', type: 'chat' },
        { id: 'broken', providerID: 'opencode', name: 'Broken Model', type: 'chat' },
        { id: 'qwen3-coder:30b', providerID: 'ollama', name: 'Qwen3-Coder 30B', type: 'chat' },
        { id: 'gemma4:12b', providerID: 'ollama', name: 'gemma4:12b', type: 'chat' }
    ];
    const requests = [];
    let seq = 0;
    const now = () => Date.now();

    // Each completed reply costs one cent. Its new input grows by 1000 tokens with every reply in the session,
    // so the tests can tell which reply a figure came from. Other counts stay the same.
    /** Adds one reply's usage to the session totals, and returns that reply's tokens. */
    function recordTurn(session) {
        session.turns = (session.turns || 0) + 1;
        const turn = {
            input: 1000 * session.turns,
            output: 50,
            reasoning: 30,
            cache: { read: 200, write: 0 }
        };
        const totals = session.info.tokens;
        totals.input += turn.input;
        totals.output += turn.output;
        totals.reasoning += turn.reasoning;
        totals.cache.read += turn.cache.read;
        totals.cache.write += turn.cache.write;
        session.info.cost = Math.round((session.info.cost + 0.01) * 100) / 100;
        return { ...turn, cache: { ...turn.cache } };
    }

    function json(res, status, body) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
    }

    function listPage(session, query) {
        const dir = query.get('cursor') ? query.get('cursor').split(':')[0] : query.get('order') || 'desc';
        const offset = query.get('cursor') ? Number(query.get('cursor').split(':')[1]) : 0;
        const limit = Number(query.get('limit')) || 50;
        const ordered = dir === 'asc' ? session.messages.slice() : session.messages.slice().reverse();
        const page = ordered.slice(offset, offset + limit);
        const next = offset + limit < ordered.length ? `${dir}:${offset + limit}` : null;
        return { data: page, cursor: { previous: null, next } };
    }

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => (raw += chunk));
        req.on('end', async () => {
            const url = new URL(req.url, 'http://localhost');
            const body = raw ? JSON.parse(raw) : {};
            requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization });

            const expected = `Basic ${Buffer.from(`opencode:${opts.password}`).toString('base64')}`;
            if (req.headers.authorization !== expected) {
                return json(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
            }

            const parts = url.pathname.split('/').filter(Boolean); // ['api', 'session', id, ...]

            if (req.method === 'GET' && url.pathname === '/api/model') {
                const ready = Date.now() >= modelsReadyAt;
                return json(res, 200, { location: { directory: '/fake' }, data: ready ? models : [] });
            }
            if (req.method === 'POST' && url.pathname === '/api/location/reload') {
                return json(res, 204);
            }
            if (req.method === 'GET' && url.pathname === '/api/session') {
                const limit = Number(url.searchParams.get('limit')) || 50;
                const data = [...sessions.values()]
                    .map(s => s.info)
                    .sort((a, b) => b.time.updated - a.time.updated)
                    .slice(0, limit);
                return json(res, 200, { data });
            }
            if (req.method === 'POST' && url.pathname === '/api/session') {
                const id = `ses_${++seq}`;
                const info = {
                    id,
                    projectID: 'fake',
                    cost: 0,
                    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                    time: { created: now(), updated: now() },
                    title: body.title || 'Untitled chat',
                    // Like OpenCode: the folder asked for, otherwise the folder the server was started in.
                    location: { directory: body.location?.directory || '/fake' }
                };
                sessions.set(id, { info, model: null, messages: [], permissionRequests: [], lastDecision: null });
                return json(res, 200, { data: info });
            }

            const session = parts[1] === 'session' && parts[2] ? sessions.get(parts[2]) : undefined;
            if (parts[1] === 'session' && parts[2] && !session) {
                return json(res, 404, { _tag: 'SessionNotFoundError', message: `Session not found: ${parts[2]}` });
            }

            if (session && req.method === 'POST' && parts[3] === 'model') {
                session.model = body.model;
                return json(res, 200, {});
            }

            if (session && req.method === 'POST' && parts[3] === 'prompt') {
                if (opts.promptDelayMs) {
                    await sleep(opts.promptDelayMs);
                }
                const userId = `msg_${++seq}`;
                session.messages.push({ id: userId, type: 'user', text: body.text, time: { created: now() } });
                session.info.time.updated = now();
                const modelId = session.model ? session.model.id : '';
                if (opts.askPermission && modelId !== 'broken') {
                    // The model asks to run a command. The reply waits until the request is answered:
                    // an allow finishes the reply, a deny finishes it with a "Denied" answer.
                    session.lastDecision = null;
                    session.permissionRequests.push({
                        id: `per_${++seq}`,
                        sessionID: session.info.id,
                        action: 'bash',
                        resources: ['ls -la'],
                        metadata: {}
                    });
                    const finish = () => {
                        if (session.permissionRequests.length > 0) {
                            setTimeout(finish, 100);
                            return;
                        }
                        const denied = session.lastDecision === 'reject';
                        session.messages.push({
                            id: `msg_${++seq}`,
                            type: 'assistant',
                            model: session.model,
                            content: [{ type: 'text', text: denied ? `Denied: ${body.text}` : `Reply to: ${body.text}` }],
                            time: { created: now(), completed: now() },
                            tokens: recordTurn(session)
                        });
                        session.messages.push({ id: `msg_${++seq}`, type: 'idle', outcome: 'succeeded', time: { created: now() } });
                    };
                    setTimeout(finish, opts.replyDelayMs);
                    return json(res, 200, { data: { id: userId, sessionID: session.info.id, type: 'user' } });
                }
                if (opts.toolCall && modelId !== 'broken') {
                    // A tool call starts as "running", then completes and is followed by the answer text.
                    const toolMessage = {
                        id: `msg_${++seq}`,
                        type: 'assistant',
                        model: session.model,
                        content: [{ type: 'tool', name: 'bash', state: { status: 'running', input: {} } }],
                        time: { created: now() }
                    };
                    session.messages.push(toolMessage);
                    setTimeout(() => {
                        toolMessage.content[0].state = { status: 'completed', input: {}, content: [] };
                        toolMessage.content.push({ type: 'text', text: `Reply to: ${body.text}` });
                        toolMessage.time.completed = now();
                        toolMessage.tokens = recordTurn(session);
                        session.messages.push({ id: `msg_${++seq}`, type: 'idle', outcome: 'succeeded', time: { created: now() } });
                    }, opts.replyDelayMs);
                    return json(res, 200, { data: { id: userId, sessionID: session.info.id, type: 'user' } });
                }
                setTimeout(() => {
                    if (modelId === 'broken') {
                        session.messages.push({ id: `msg_${++seq}`, type: 'idle', outcome: 'failed', time: { created: now() } });
                        return;
                    }
                    session.messages.push({
                        id: `msg_${++seq}`,
                        type: 'assistant',
                        model: session.model,
                        content: [
                            { type: 'reasoning', text: 'Thinking about it' },
                            { type: 'text', text: `Reply to: ${body.text}` }
                        ],
                        time: { created: now(), completed: now() },
                        tokens: recordTurn(session)
                    });
                    session.messages.push({ id: `msg_${++seq}`, type: 'idle', outcome: 'succeeded', time: { created: now() } });
                    session.info.time.updated = now();
                }, opts.replyDelayMs);
                return json(res, 200, { data: { id: userId, sessionID: session.info.id, type: 'user' } });
            }

            if (session && req.method === 'GET' && parts[3] === 'permission' && parts.length === 4) {
                return json(res, 200, { data: session.permissionRequests });
            }

            if (session && req.method === 'POST' && parts[3] === 'permission' && parts[5] === 'reply') {
                const requestId = parts[4];
                const index = session.permissionRequests.findIndex(request => request.id === requestId);
                if (index < 0) {
                    return json(res, 404, { _tag: 'PermissionNotFoundError', requestID: requestId, message: `Permission not found: ${requestId}` });
                }
                session.permissionRequests.splice(index, 1);
                session.lastDecision = body.decision;
                return json(res, 200, {});
            }

            if (session && req.method === 'GET' && parts.length === 3) {
                return json(res, 200, { data: session.info });
            }

            if (session && req.method === 'GET' && parts[3] === 'message') {
                return json(res, 200, listPage(session, url.searchParams));
            }

            return json(res, 404, { message: `Not found: ${req.method} ${url.pathname}` });
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    return {
        url: `http://127.0.0.1:${port}`,
        password: () => opts.password,
        options: opts,
        sessions,
        requests,
        close: () => new Promise(resolve => server.close(resolve))
    };
}

module.exports = { startFakeOpenCode, sleep };
