// A small fake of Ollama's model list (GET /api/tags), so tests can say which models are "installed".
const http = require('http');

/**
 * Starts a fake Ollama server on a random local port.
 * `installed` is the list of model names it reports, for example ['qwen3-coder:30b'].
 */
async function startFakeOllama(installed = []) {
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/tags') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: installed.map(name => ({ name, model: name })) }));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(resolve => server.close(resolve))
    };
}

module.exports = { startFakeOllama };
