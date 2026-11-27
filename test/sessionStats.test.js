const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const stats = require(path.join(__dirname, '..', 'extension', 'out', 'sessionStats.js'));

const tokens = (input, output, cacheRead = 0, cacheWrite = 0, reasoning = 0) => ({
    input,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite }
});

test('the context used by a reply is its prompt (new and cached) plus its answer', () => {
    assert.equal(stats.contextUsedFrom(tokens(1000, 50, 200, 30)), 1280);
    assert.equal(stats.contextUsedFrom(tokens(0, 0)), 0);
});

test('reasoning tokens count towards the context, because they take up space in the window', () => {
    // tokens(input, output, cacheRead, cacheWrite, reasoning)
    assert.equal(stats.contextUsedFrom(tokens(1000, 50, 200, 0, 30)), 1280);
    assert.equal(stats.contextUsedFrom(tokens(0, 0, 0, 0, 22)), 22);
});

test('the context percentage is rounded, capped at 100, and unknown without a window size', () => {
    assert.equal(stats.contextPercent(1250, 32000), 4);
    assert.equal(stats.contextPercent(16000, 32000), 50);
    assert.equal(stats.contextPercent(40000, 32000), 100);
    assert.equal(stats.contextPercent(1250, undefined), undefined);
    assert.equal(stats.contextPercent(1250, 0), undefined);
});

test('token counts are shown in thousands and millions', () => {
    assert.equal(stats.formatTokens(0), '0');
    assert.equal(stats.formatTokens(950), '950');
    assert.equal(stats.formatTokens(1000), '1.0k');
    assert.equal(stats.formatTokens(12345), '12.3k');
    assert.equal(stats.formatTokens(2500000), '2.5M');
});

test('cost is shown in dollars, with tiny amounts marked as under a cent', () => {
    assert.equal(stats.formatCost(0), '$0.00');
    assert.equal(stats.formatCost(0.004), '<$0.01');
    assert.equal(stats.formatCost(0.01), '$0.01');
    assert.equal(stats.formatCost(1.5), '$1.50');
});

test('the summary line lists input, output, cached tokens, cost and context', () => {
    const { summary, detail } = stats.describeStats({
        cost: 0.01,
        tokens: tokens(1000, 50, 200),
        lastTurnContext: 1250,
        contextLimit: 32000
    });
    assert.equal(summary, '1.0k in · 50 out · 200 cached · $0.01 · context 4%');
    assert.match(detail, /1250|1\.3k|1\.2k/, 'the tooltip gives the context figures');
    assert.match(detail, /of 32\.0k tokens/);
});

test('without a known window size the summary has no context percentage', () => {
    const { summary, detail } = stats.describeStats({
        cost: 0,
        tokens: tokens(1000, 50, 200),
        lastTurnContext: 1250,
        contextLimit: undefined
    });
    assert.equal(summary, '1.0k in · 50 out · 200 cached · $0.00');
    assert.match(detail, /Window size unknown/);
});

test('without any reply yet there is no context figure at all', () => {
    const { summary } = stats.describeStats({ cost: 0, tokens: tokens(0, 0) });
    assert.equal(summary, '0 in · 0 out · 0 cached · $0.00');
});
