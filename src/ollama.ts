import * as http from 'http';
import * as https from 'https';

/**
 * Returns the names of the models installed in Ollama, as Ollama lists them (for example "qwen3-coder:30b").
 * Throws if Ollama cannot be reached.
 */
export function listInstalledOllamaModels(baseUrl: string): Promise<Set<string>> {
    const url = new URL('/api/tags', baseUrl);
    const transport = url.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        const req = transport.get(url, { timeout: 5000 }, res => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', chunk => (raw += chunk));
            res.on('end', () => {
                if ((res.statusCode ?? 500) >= 400) {
                    reject(new Error(`Ollama answered HTTP ${res.statusCode}.`));
                    return;
                }
                try {
                    const body = JSON.parse(raw) as { models?: { name?: string; model?: string }[] };
                    const names = new Set<string>();
                    for (const model of body.models ?? []) {
                        for (const name of [model.name, model.model]) {
                            if (name) {
                                names.add(normalizeOllamaName(name));
                            }
                        }
                    }
                    resolve(names);
                } catch {
                    reject(new Error('Ollama returned an unexpected response.'));
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('Timed out asking Ollama for its models.')));
        req.on('error', reject);
    });
}

/** Ollama treats "name" and "name:latest" as the same model. */
export function normalizeOllamaName(name: string): string {
    return name.includes(':') ? name : `${name}:latest`;
}
