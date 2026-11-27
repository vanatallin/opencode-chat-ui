// Turns OpenCode's token and cost figures into the short line shown under the chat header.

export interface TokenUsage {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
}

/** Totals for the whole session, plus the size of the most recent reply's context, if known. */
export interface SessionStatsData {
    cost: number;
    tokens: TokenUsage;
    /** Tokens the model read for its last reply (prompt, cached prompt, and the answer it wrote). */
    lastTurnContext?: number;
    /** The model's context window in tokens, if OpenCode knows it. */
    contextLimit?: number;
}

/**
 * How full the context was for the last reply: the prompt it read (new and cached), plus everything it
 * generated (answer and reasoning). OpenCode reports reasoning separately from output, and both take up
 * space in the context window. Checked against a real session: new input plus cache read equals the whole prompt.
 */
export function contextUsedFrom(tokens: TokenUsage): number {
    return tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning;
}

/** Percentage of the context window used, rounded and capped at 100. Undefined when the window size is unknown. */
export function contextPercent(used: number, limit: number | undefined): number | undefined {
    if (!limit || limit <= 0) {
        return undefined;
    }
    return Math.min(100, Math.round((used / limit) * 100));
}

/** 950 -> "950", 12345 -> "12.3k", 2500000 -> "2.5M". */
export function formatTokens(count: number): string {
    if (count < 1000) {
        return String(Math.round(count));
    }
    if (count < 1_000_000) {
        return `${(count / 1000).toFixed(1)}k`;
    }
    return `${(count / 1_000_000).toFixed(1)}M`;
}

/** 0 -> "$0.00", 0.004 -> "<$0.01", 1.5 -> "$1.50". */
export function formatCost(usd: number): string {
    if (usd === 0) {
        return '$0.00';
    }
    if (usd < 0.01) {
        return '<$0.01';
    }
    return `$${usd.toFixed(2)}`;
}

/**
 * The one-line summary shown in the chat, and a longer description for the tooltip.
 * Example: "1.0k in · 50 out · 200 cached · $0.01 · context 4%".
 */
export function describeStats(stats: SessionStatsData): { summary: string; detail: string } {
    const { tokens, cost } = stats;
    const parts = [
        `${formatTokens(tokens.input)} in`,
        `${formatTokens(tokens.output)} out`,
        `${formatTokens(tokens.cache.read)} cached`,
        formatCost(cost)
    ];

    const detailLines = [
        `Session: ${formatTokens(tokens.input)} input, ${formatTokens(tokens.output)} output, ` +
            `${formatTokens(tokens.reasoning)} reasoning, ${formatTokens(tokens.cache.read)} cache read, ` +
            `${formatTokens(tokens.cache.write)} cache written. Cost ${formatCost(cost)}.`
    ];

    if (stats.lastTurnContext !== undefined) {
        const percent = contextPercent(stats.lastTurnContext, stats.contextLimit);
        if (percent !== undefined) {
            parts.push(`context ${percent}%`);
            detailLines.push(
                `Context: ${formatTokens(stats.lastTurnContext)} of ${formatTokens(stats.contextLimit ?? 0)} tokens in the last reply.`
            );
        } else {
            detailLines.push(`Context in the last reply: ${formatTokens(stats.lastTurnContext)} tokens. Window size unknown.`);
        }
    }

    return { summary: parts.join(' · '), detail: detailLines.join('\n') };
}
