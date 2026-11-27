// Helpers to drive the chat view the way VS Code does: a provider, a webview with HTML, and a DOM for the script.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const stub = require('./vscode-stub');

const ROOT = path.resolve(__dirname, '..', '..');

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Polls until `check()` returns true, or throws after `timeoutMs`. */
async function waitFor(check, timeoutMs = 15000, label = 'condition') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) {
            return;
        }
        await sleep(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

/** Creates a provider with the stub 'vscode' module and the given secret storage. */
function createProvider() {
    stub.install();
    const { OpenCodeChatViewProvider } = require(path.join(ROOT, 'extension', 'out', 'chatViewProvider.js'));
    return new OpenCodeChatViewProvider({ fsPath: ROOT }, stub.secrets);
}

/**
 * Attaches the provider to a fake webview. `onPost` receives every message the extension sends.
 * Returns `sent` (all messages to the webview) and `fromWebview(message)` to simulate the page talking back.
 */
function attach(provider, onPost = () => undefined) {
    const sent = [];
    let handler = () => undefined;
    const webview = {
        options: {},
        cspSource: "'self'",
        html: '',
        asWebviewUri: uri => uri.fsPath,
        postMessage: async message => {
            sent.push(message);
            onPost(message);
            return true;
        },
        onDidReceiveMessage: fn => {
            handler = fn;
            return { dispose() {} };
        }
    };
    provider.resolveWebviewView({ webview, onDidDispose: () => ({ dispose() {} }) });
    return {
        sent,
        html: webview.html,
        fromWebview: message => handler(message)
    };
}

/**
 * Loads the real chat HTML and media/main.js into a DOM.
 * With `connect` set, the page's messages go to the provider; otherwise they are only recorded.
 * Returns the window and the list of messages the page sent.
 */
const openPages = [];

function loadPage(view, { connect = false } = {}) {
    // The page's own scripts are run below, so remove the tags from the HTML.
    const html = view.html.replace(/<script[^>]*><\/script>/g, '');
    const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
    openPages.push(dom);
    const window = dom.window;
    const fromPage = [];
    window.acquireVsCodeApi = () => ({
        postMessage: message => {
            fromPage.push(message);
            if (connect) {
                view.fromWebview(message);
            }
        }
    });
    // Same order as the real page: sanitiser, Markdown renderer, then the page script.
    for (const file of ['purify.min.js', 'marked.umd.js']) {
        window.eval(fs.readFileSync(path.join(ROOT, 'media', 'vendor', file), 'utf8'));
    }
    window.eval(fs.readFileSync(path.join(ROOT, 'media', 'main.js'), 'utf8'));
    return {
        window,
        fromPage,
        $: selector => window.document.querySelector(selector),
        $$: selector => [...window.document.querySelectorAll(selector)],
        /** Delivers a message to the page, as the extension would. */
        deliver: data => window.dispatchEvent(new window.MessageEvent('message', { data })),
        type: (selector, value) => {
            const element = window.document.querySelector(selector);
            element.value = value;
            element.dispatchEvent(new window.Event('input'));
        },
        press: (selector, key, extra = {}) => {
            const target = selector === 'document' ? window.document : window.document.querySelector(selector);
            target.dispatchEvent(new window.KeyboardEvent('keydown', { key, ...extra }));
        },
        click: selector => window.document.querySelector(selector).click(),
        focus: selector => window.document.querySelector(selector).dispatchEvent(new window.Event('focus'))
    };
}

/** Closes every page opened so far, so their timers do not keep the test process running. */
function closeAllPages() {
    while (openPages.length > 0) {
        openPages.pop().window.close();
    }
}

module.exports = { createProvider, attach, loadPage, closeAllPages, waitFor, sleep, ROOT };
