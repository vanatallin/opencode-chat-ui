// Saves MCP servers in OpenCode's configuration files, so they are still there after OpenCode restarts.
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { McpServerConfig } from './openCodeClient';

/** The file OpenCode reads for a project folder, or for the user when `directory` is undefined. */
export async function configPath(directory?: string): Promise<string> {
    const base = directory ?? path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
    const names = ['opencode.json', 'opencode.jsonc'];
    const candidates = [...names, ...(directory ? names.map(name => path.join('.opencode', name)) : [])]
        .map(name => path.join(base, name));
    for (const candidate of candidates) {
        if (await fs.stat(candidate).then(info => info.isFile(), () => false)) {
            return candidate;
        }
    }
    return candidates[0];
}

/** The parsed file, {} if there is none, or undefined if it can't be rewritten without losing something. */
async function read(file: string): Promise<any> {
    let text: string;
    try {
        text = await fs.readFile(file, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return {};
        }
        throw error;
    }
    try {
        const config = JSON.parse(text); // fails on comments, which rewriting would delete
        return config && typeof config === 'object' && !Array.isArray(config) ? config : undefined;
    } catch {
        return undefined;
    }
}

async function write(file: string, config: unknown) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
}

/** Adds the server to the file. Returns false, leaving the file untouched, if it must be edited by hand. */
export async function saveServer(file: string, name: string, server: McpServerConfig): Promise<boolean> {
    const config = await read(file);
    // Older configurations list servers directly under "mcp"; adding "servers" beside them would mix formats.
    if (!config || Object.values(config.mcp ?? {}).some(value => (value as { type?: unknown })?.type !== undefined)) {
        return false;
    }
    config.mcp = { ...config.mcp, servers: { ...config.mcp?.servers, [name]: server } };
    await write(file, config);
    return true;
}

/** Removes the server from the file: "removed", "absent", or "manual" if the file must be edited by hand. */
export async function deleteServer(file: string, name: string): Promise<'removed' | 'absent' | 'manual'> {
    const config = await read(file);
    if (!config) {
        const text = await fs.readFile(file, 'utf8');
        return text.includes(JSON.stringify(name)) ? 'manual' : 'absent';
    }
    if (!config.mcp?.servers || !Object.prototype.hasOwnProperty.call(config.mcp.servers, name)) {
        return 'absent';
    }
    delete config.mcp.servers[name];
    await write(file, config);
    return 'removed';
}
