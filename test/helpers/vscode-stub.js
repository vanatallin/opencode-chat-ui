// A stand-in for the 'vscode' module, so the extension code can run under Node in tests.
const Module = require('module');

const state = {
    config: {},
    secrets: new Map(),
    messages: [],
    opened: [],
    commands: new Map(),
    executed: [],
    /** What the next showInputBox call returns; undefined means the user cancelled. */
    nextInput: undefined,
    /** The folder open in VS Code, as a path. */
    folder: undefined,
    /** Everything written to output channels. */
    output: []
};

const secrets = {
    get: async key => state.secrets.get(key),
    store: async (key, value) => {
        state.secrets.set(key, value);
    },
    delete: async key => {
        state.secrets.delete(key);
    }
};

const vscodeStub = {
    ProgressLocation: { Notification: 15 },
    Uri: {
        joinPath: (base, ...parts) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
        file: fsPath => ({ fsPath }),
        parse: value => ({ scheme: new URL(value).protocol.replace(/:$/, ''), toString: () => value })
    },
    env: {
        openExternal: async uri => {
            state.opened.push(uri.toString());
            return true;
        }
    },
    workspace: {
        getConfiguration: () => ({ get: key => state.config[key] }),
        /** The folder open in VS Code, if any. Tests set it with state.folder. */
        get workspaceFolders() {
            return state.folder ? [{ uri: { fsPath: state.folder } }] : undefined;
        }
    },
    window: {
        showInformationMessage: message => state.messages.push(['info', message]),
        showWarningMessage: message => state.messages.push(['warning', message]),
        showErrorMessage: async message => {
            state.messages.push(['error', message]);
            return undefined; // the user closed the message without choosing a button
        },
        showInputBox: async () => state.nextInput,
        createOutputChannel: () => ({
            append: text => state.output.push(text),
            appendLine: line => state.output.push(`${line}\n`),
            show() {},
            dispose() {}
        }),
        withProgress: async (_options, task) => task({ report() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} })
    },
    commands: {
        registerCommand: (id, handler) => {
            state.commands.set(id, handler);
            return { dispose() {} };
        },
        executeCommand: async id => {
            state.executed.push(id);
        }
    }
};

let installed = false;

/** Makes require('vscode') return the stub. Call before loading anything from extension/out. */
function install() {
    if (installed) {
        return;
    }
    installed = true;
    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
        if (request === 'vscode') {
            return vscodeStub;
        }
        return originalLoad.call(this, request, ...rest);
    };
}

/** Clears settings, saved secrets and recorded notifications between tests. */
function reset() {
    state.config = {};
    state.secrets.clear();
    state.messages.length = 0;
    state.opened.length = 0;
    state.commands.clear();
    state.executed.length = 0;
    state.nextInput = undefined;
    state.folder = undefined;
    state.output.length = 0;
    delete process.env.OPENCODE_SERVER_PASSWORD;
}

module.exports = { install, reset, state, secrets, vscodeStub };
