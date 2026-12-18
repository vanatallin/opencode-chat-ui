// Runs the chat page in a real Chromium, the way VS Code's webview does.
// The extension's provider runs in Node (as in the other tests), and each message is passed
// between it and the page: page -> provider through a function exposed to the page, provider -> page
// as a 'message' event on the window. The page's HTML, CSS and scripts are served from media/ over HTTP.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { test: base, expect } = require('@playwright/test');
const stub = require('../helpers/vscode-stub');
const { startFakeOpenCode } = require('../helpers/fake-opencode');
const { createProvider, ROOT } = require('../helpers/webview');

const MEDIA = path.join(ROOT, 'media');
const CONTENT_TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

/** Serves the chat HTML at / and the files in media/ under /media/. Nothing else is served. */
function startStaticServer(getHtml) {
    return new Promise(resolve => {
        const server = http.createServer((req, res) => {
            const { pathname } = new URL(req.url, 'http://localhost');
            if (pathname === '/') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(getHtml());
                return;
            }
            if (pathname.startsWith('/media/')) {
                const file = path.normalize(path.join(ROOT, pathname));
                if (file.startsWith(MEDIA + path.sep) && fs.existsSync(file)) {
                    res.writeHead(200, { 'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream' });
                    fs.createReadStream(file).pipe(res);
                    return;
                }
            }
            res.writeHead(404);
            res.end();
        });
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

const test = base.extend({
    /** Options for the fake OpenCode server. A test sets them with test.use({ serverOptions: {...} }). */
    serverOptions: [{}, { option: true }],

    /** A chat page wired to the provider and the fake server. */
    chat: async ({ page, serverOptions }, use) => {
        stub.reset();
        const server = await startFakeOpenCode(serverOptions);
        stub.state.config = { serverUrl: server.url, ollamaUrl: 'http://127.0.0.1:1' };
        await stub.secrets.store('opencode-chat-ui.serverPassword', server.password());

        // Errors in the page, and anything the browser blocks (such as a Content Security Policy violation).
        const problems = [];
        page.on('pageerror', error => problems.push(`page error: ${error.message}`));
        page.on('console', message => {
            if (message.type() === 'error' && /Content Security Policy/.test(message.text())) {
                problems.push(message.text());
            }
        });

        let html = '';
        const staticServer = await startStaticServer(() => html);
        const baseUrl = `http://127.0.0.1:${staticServer.address().port}`;

        // Messages from the provider go to the page as 'message' events, in the order they were sent.
        const sent = [];
        let delivery = Promise.resolve();
        let fromPage = () => undefined;
        const webview = {
            options: {},
            cspSource: "'self'",
            html: '',
            asWebviewUri: uri => baseUrl + uri.fsPath.slice(ROOT.length),
            postMessage: async message => {
                sent.push(message);
                delivery = delivery
                    .then(() => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), message))
                    .catch(() => undefined);
                return true;
            },
            onDidReceiveMessage: handler => {
                fromPage = handler;
                return { dispose() {} };
            }
        };
        const provider = createProvider();
        provider.resolveWebviewView({ webview, onDidDispose: () => ({ dispose() {} }) });
        html = webview.html;

        // The page calls acquireVsCodeApi() before its script runs, as in VS Code.
        await page.exposeFunction('__postToExtension', message => fromPage(message));
        await page.addInitScript(() => {
            window.acquireVsCodeApi = () => ({ postMessage: message => window.__postToExtension(message) });
        });

        await page.goto(`${baseUrl}/`);
        await expect(page.locator('#model-search')).toBeEnabled();

        await use({ page, server, sent, baseUrl, provider });

        staticServer.closeAllConnections();
        await new Promise(resolve => staticServer.close(resolve));
        await server.close();
        expect(problems, 'problems in the page').toEqual([]);
    }
});

module.exports = { test, expect };
