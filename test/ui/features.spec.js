// Browser tests for question forms, folded thinking, commands, model search and status lines.
const { test, expect } = require('./fixtures');
const stub = require('../helpers/vscode-stub');

async function send(page, text) {
    await page.locator('#message-input').fill(text);
    await page.locator('#message-input').press('Enter');
}

const lastAnswer = page => page.locator('.message.assistant .answer').last();

test.describe('question form from the model', () => {
    test.use({ serverOptions: { askQuestion: true } });

    test('checks required fields, shows dependent fields and sends the answers', async ({ chat }) => {
        const { page, server } = chat;
        await send(page, 'ask me');
        const panel = page.locator('#form-panel');
        await expect(panel.locator('.form-title')).toHaveText('Quick questions');

        const submit = panel.getByRole('button', { name: 'Send answers' });
        await submit.click();
        await expect(panel.locator('.form-error')).toContainText('Your name is required.');

        const field = key => panel.locator(`.form-field[data-key="${key}"]`);
        await expect(field('reason')).toBeVisible();
        await field('agree').locator('input').check();
        await expect(field('reason')).toBeHidden();

        await field('name').locator('input').fill('Ada');
        await field('count').locator('input').fill('3');
        await submit.click();

        await expect(panel).toBeHidden();
        await expect(lastAnswer(page)).toContainText('Answered:');
        const answer = [...server.sessions.values()][0].formAnswer;
        expect(answer).toMatchObject({ name: 'Ada', count: 3, agree: true });
        expect(answer).not.toHaveProperty('reason');
    });

    test('fits a narrow, short sidebar and can be cancelled', async ({ chat }) => {
        const { page } = chat;
        await page.setViewportSize({ width: 260, height: 500 });
        await send(page, 'ask me');
        const panel = page.locator('#form-panel');
        await expect(panel).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(260);

        const cancel = panel.getByRole('button', { name: 'Cancel' });
        await cancel.scrollIntoViewIfNeeded();
        await expect(cancel).toBeInViewport();
        await cancel.click();
        await expect(panel).toBeHidden();
        await expect(lastAnswer(page)).toContainText('No answer given.');
    });
});

test.describe('folded thinking', () => {
    test('is one closed line above the answer, and opens and closes on click', async ({ chat }) => {
        const { page } = chat;
        await send(page, 'think first');
        await expect(lastAnswer(page)).toHaveText('Reply to: think first');

        const steps = page.locator('.steps').last();
        const thought = steps.locator('.thinking-text');
        await expect(steps.locator('.steps-preview')).toHaveText('Thinking about it');
        await expect(thought).toBeHidden();
        await steps.locator('summary').click();
        await expect(thought).toBeVisible();
        await steps.locator('summary').click();
        await expect(thought).toBeHidden();
    });

    test('a very long line is cut off instead of widening a narrow sidebar', async ({ chat }) => {
        const { page } = chat;
        await page.setViewportSize({ width: 260, height: 600 });
        const long = 'unbroken'.repeat(60);
        await page.evaluate(text => window.dispatchEvent(new MessageEvent('message', {
            data: { command: 'restore', messages: [{ role: 'assistant', text: 'Done.', steps: [{ type: 'thinking', text }] }] }
        })), long);

        const summary = page.locator('.steps summary');
        const oneLine = (await summary.boundingBox()).height;
        expect(oneLine).toBeLessThan(30);
        const fits = () => page.evaluate(() => {
            const chatArea = document.querySelector('#chat-messages');
            return chatArea.scrollWidth <= chatArea.clientWidth && document.documentElement.scrollWidth <= innerWidth;
        });
        expect(await fits()).toBe(true);
        await summary.click();
        expect(await fits()).toBe(true);
    });
});

test.describe('folded tool calls', () => {
    test.use({ serverOptions: { toolCall: true, replyDelayMs: 4000 } });

    test('stay open while the reply updates, and count the calls', async ({ chat }) => {
        const { page } = chat;
        await send(page, 'run it');
        const steps = page.locator('.steps').last();
        await expect(steps.locator('.steps-preview')).toHaveText('bash (running)');
        await steps.locator('summary').click();

        await expect(lastAnswer(page)).toHaveText('Reply to: run it', { timeout: 15000 });
        await expect(steps.locator('.steps-label')).toHaveText('Thinking \u00B7 1 tool call');
        await expect(steps.locator('.tool-line')).toBeVisible();
        await expect(steps.locator('.tool-line')).toContainText('bash (completed)');
    });
});

test.describe('header, commands and errors', () => {
    test('/mcp asks the extension for the MCP menu and adds nothing to the chat', async ({ chat }) => {
        const { page, server } = chat;
        const before = await page.locator('.message').count();
        await send(page, '/mcp');

        await expect.poll(() => stub.state.executed).toContain('opencode-chat-ui.manageMcp');
        await expect(page.locator('#message-input')).toHaveValue('');
        await expect(page.locator('.message')).toHaveCount(before);
        expect(server.requests.some(r => r.path.endsWith('/prompt'))).toBe(false);
    });

    test('models can be searched and chosen with the keyboard', async ({ chat }) => {
        const { page } = chat;
        const search = page.locator('#model-search');
        await search.click();
        await search.fill('no lim');
        await expect(page.locator('#model-list .model-item')).toHaveText(['No Limit (opencode)']);
        await search.press('Enter');
        await expect(search).toHaveValue('No Limit (opencode)');
        await expect(page.locator('#model-list')).toBeHidden();

        await search.click();
        await search.press('ArrowDown');
        await search.press('Enter');
        await expect(search).toHaveValue('Broken Model (opencode)');
    });

    test('a failed reply is shown as an error, and New chat clears it', async ({ chat }) => {
        const { page, provider } = chat;
        const search = page.locator('#model-search');
        await search.click();
        await search.fill('broken');
        await search.press('Enter');
        await send(page, 'fail please');
        await expect(page.locator('.message.error')).toContainText('could not get a reply');
        await expect(page.locator('#send-button')).toBeEnabled();

        provider.newChat(); // what the + button in the view's title bar runs
        await expect(page.locator('.message.error')).toHaveCount(0);
        await expect(page.locator('.message.user')).toHaveCount(0);
    });

    test('the session line shows the totals after a reply', async ({ chat }) => {
        const { page } = chat;
        const stats = page.locator('#session-stats');
        await expect(stats).toBeHidden();
        await send(page, 'count this');
        await expect(stats).toContainText('1.0k in');
        await expect(stats).toContainText('$0.01');
    });

    test('reload shows a lost connection in the status line, and clears it once back', async ({ chat }) => {
        const { page, server } = chat;
        const status = page.locator('#connection-status');
        const reload = page.locator('#refresh-button');

        stub.state.config.serverUrl = 'http://127.0.0.1:1';
        await reload.click();
        await expect(status).toContainText('Cannot reach OpenCode');
        await expect(page.locator('.message.error')).toHaveCount(0);

        stub.state.config.serverUrl = server.url;
        await reload.click();
        await expect(status).toBeHidden();
        await expect(page.locator('#send-button')).toBeEnabled();
    });
});
