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
    output: [],
    /** Answers for the next menus, in order: text that the chosen item's label contains, or undefined to close. */
    picks: [],
    /** Answers for the next input boxes, in order. */
    inputs: [],
    /** Every menu shown: its title and item labels. */
    menus: [],
    /** The button chosen in the next warning. */
    warningChoice: undefined,
    shownFiles: [],
    clipboard: '',
    /** Set to make the next progress notification look cancelled. */
    cancelProgress: false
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
        clipboard: {
            writeText: async text => {
                state.clipboard = text;
            }
        },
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
        showWarningMessage: async message => {
            state.messages.push(['warning', message]);
            return state.warningChoice;
        },
        showQuickPick: async (items, options) => {
            state.menus.push({ title: options.title, labels: items.map(item => item.label) });
            const wanted = state.picks.shift();
            if (wanted === undefined) {
                return undefined;
            }
            const found = items.find(item => item.label.includes(wanted));
            if (!found) {
                throw new Error(`No "${wanted}" in menu "${options.title}": ${items.map(item => item.label)}`);
            }
            return found;
        },
        showTextDocument: async uri => {
            state.shownFiles.push(uri.fsPath);
        },
        showErrorMessage: async message => {
            state.messages.push(['error', message]);
            return undefined; // the user closed the message without choosing a button
        },
        showInputBox: async () => (state.inputs.length ? state.inputs.shift() : state.nextInput),
        createOutputChannel: () => ({
            append: text => state.output.push(text),
            appendLine: line => state.output.push(`${line}\n`),
            show() {},
            dispose() {}
        }),
        withProgress: async (_options, task) =>
            task({ report() {} }, { get isCancellationRequested() { return state.cancelProgress; } }),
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
    state.picks.length = 0;
    state.inputs.length = 0;
    state.menus.length = 0;
    state.shownFiles.length = 0;
    state.warningChoice = undefined;
    state.clipboard = '';
    state.cancelProgress = false;
    delete process.env.OPENCODE_SERVER_PASSWORD;
}

module.exports = { install, reset, state, secrets, vscodeStub };
