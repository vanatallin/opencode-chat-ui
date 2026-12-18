import * as vscode from 'vscode';
import { ChildProcess, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as http from 'http';
import * as os from 'os';
import { PASSWORD_SECRET_KEY, isLoopbackUrl, readSettings, resolvePassword } from './settings';

/** What `start()` did: it started a server, or one was already there. */
export type StartOutcome = 'started' | 'already-running';

interface Target {
    /** Address the server listens on, as `opencode serve --hostname` takes it. */
    host: string;
    port: number;
    origin: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Starts and stops a local `opencode serve` for the chat. Only a server this class started is ever stopped.
 *
 * The server's password is chosen here: the saved one if there is one, otherwise a new random one that is saved
 * in VS Code's secret storage. It is handed to OpenCode in the environment, so the chat can connect without the
 * user copying a password.
 */
export class OpenCodeServer implements vscode.Disposable {
    private child?: ChildProcess;
    private output?: vscode.OutputChannel;

    /** @param startTimeoutMs how long to wait for the new server to accept connections. */
    constructor(private readonly secrets: vscode.SecretStorage, private readonly startTimeoutMs = 30_000) {}

    /** True while a server started by this extension is running. */
    get running(): boolean {
        return this.child !== undefined;
    }

    /** Starts OpenCode at opencode-chat-ui.serverUrl, unless something is already listening there. */
    async start(): Promise<StartOutcome> {
        const settings = readSettings();
        const target = parseTarget(settings.serverUrl);

        if (this.child || (await isListening(target.host, target.port))) {
            return 'already-running';
        }

        let password = await resolvePassword(this.secrets);
        const generated = !password;
        if (generated) {
            password = crypto.randomBytes(24).toString('base64url');
        }

        const executable = expandHome(settings.opencodePath);
        const args = ['serve', '--hostname', target.host, '--port', String(target.port)];
        const output = this.channel();
        output.appendLine(`$ ${executable} ${args.join(' ')}`);

        const isWindows = process.platform === 'win32';
        const child = spawn(isWindows && /\s/.test(executable) ? `"${executable}"` : executable, args, {
            cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            // On Linux and macOS the server gets its own process group, so stopping it also stops anything it
            // started. On Windows the command may be a .cmd file, which needs a shell.
            detached: !isWindows,
            shell: isWindows
        });
        this.child = child;
        child.stdout?.on('data', chunk => output.append(String(chunk)));
        child.stderr?.on('data', chunk => output.append(String(chunk)));
        child.on('exit', () => {
            if (this.child === child) {
                this.child = undefined;
            }
            output.appendLine('OpenCode server stopped.');
        });

        // Whichever happens first decides: the server accepts connections, the program cannot be run, or it exits.
        const failed = new Promise<never>((_, reject) => {
            child.once('error', (error: NodeJS.ErrnoException) => reject(new Error(describeSpawnError(error, settings.opencodePath))));
            child.once('exit', (code, signal) =>
                reject(new Error(`OpenCode exited before it was ready (${signal ? `signal ${signal}` : `code ${code}`}). See the "OpenCode Server" output for details.`))
            );
        });
        failed.catch(() => undefined); // it can settle after a successful start, which is fine

        let cancelled = false;
        try {
            await Promise.race([this.waitUntilListening(target, () => cancelled), failed]);
        } catch (error) {
            cancelled = true;
            if (this.child === child) {
                this.child = undefined;
            }
            kill(child);
            throw error;
        }
        // Saved only now, so a failed start does not leave a password that matches no server.
        if (generated) {
            await this.secrets.store(PASSWORD_SECRET_KEY, password);
        }
        output.appendLine(`OpenCode is listening on ${target.origin}.`);
        return 'started';
    }

    /** Stops the server this extension started. Returns false if there was none. */
    stop(): boolean {
        const child = this.child;
        if (!child) {
            return false;
        }
        this.child = undefined;
        kill(child);
        return true;
    }

    showOutput() {
        this.output?.show(true);
    }

    dispose() {
        this.stop();
        this.output?.dispose();
        this.output = undefined;
    }

    private channel(): vscode.OutputChannel {
        this.output ??= vscode.window.createOutputChannel('OpenCode Server');
        return this.output;
    }

    private async waitUntilListening(target: Target, isCancelled: () => boolean): Promise<void> {
        const deadline = Date.now() + this.startTimeoutMs;
        while (Date.now() < deadline) {
            if (isCancelled()) {
                return;
            }
            if (await isListening(target.host, target.port)) {
                return;
            }
            await sleep(250);
        }
        throw new Error(
            `OpenCode did not start listening on ${target.origin} within ${Math.round(this.startTimeoutMs / 1000)} seconds. See the "OpenCode Server" output for details.`
        );
    }
}

/** Works out where to start the server from opencode-chat-ui.serverUrl, or explains why it can't be done. */
function parseTarget(serverUrl: string): Target {
    let url: URL;
    try {
        url = new URL(serverUrl);
    } catch {
        throw new Error(`opencode-chat-ui.serverUrl is not a valid address: ${serverUrl}`);
    }
    if (!isLoopbackUrl(serverUrl)) {
        throw new Error(
            `OpenCode can only be started here when opencode-chat-ui.serverUrl points to this machine (localhost or 127.0.0.1). It points to ${url.origin}.`
        );
    }
    if (url.protocol !== 'http:') {
        throw new Error('Starting OpenCode needs an http:// address in opencode-chat-ui.serverUrl.');
    }
    if (!url.port) {
        throw new Error('Add a port to opencode-chat-ui.serverUrl, for example http://127.0.0.1:4096, so OpenCode knows where to listen.');
    }
    return {
        host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port),
        origin: url.origin
    };
}

/** True if something answers HTTP at this address. Any answer counts, including "password required". */
function isListening(host: string, port: number): Promise<boolean> {
    return new Promise(resolve => {
        const req = http.request({ host, port, path: '/', method: 'GET', timeout: 1000 }, res => {
            res.resume();
            resolve(true);
        });
        req.on('timeout', () => req.destroy());
        req.on('error', () => resolve(false));
        req.end();
    });
}

/** Lets the setting start with ~ for the home folder, which the operating system would not expand here. */
function expandHome(path: string): string {
    return path === '~' || path.startsWith('~/') || path.startsWith('~\\') ? os.homedir() + path.slice(1) : path;
}

function describeSpawnError(error: NodeJS.ErrnoException, path: string): string {
    if (error.code === 'ENOENT') {
        return `Could not find "${path}". Install OpenCode, or set opencode-chat-ui.opencodePath to the full path of the opencode executable.`;
    }
    if (error.code === 'EACCES') {
        return `"${path}" is not an executable file. Check opencode-chat-ui.opencodePath.`;
    }
    return `Could not run "${path}": ${error.message}`;
}

/** Stops the server and anything it started. */
function kill(child: ChildProcess) {
    const pid = child.pid;
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    try {
        if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
            process.kill(-pid, 'SIGTERM');
            // A server that ignores the polite request is stopped for good a little later.
            setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    try {
                        process.kill(-pid, 'SIGKILL');
                    } catch {
                        // already gone
                    }
                }
            }, 3000).unref();
        }
    } catch {
        child.kill();
    }
}
