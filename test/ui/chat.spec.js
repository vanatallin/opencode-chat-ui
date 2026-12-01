const { test, expect } = require('./fixtures');

test.describe('chat page', () => {
    test('lists the models from OpenCode and enables Send', async ({ chat }) => {
        const { page } = chat;
        await expect(page.locator('#model-search')).toHaveValue('Model One (opencode)');
        await expect(page.locator('#send-button')).toBeEnabled();

        await page.locator('#model-search').click();
        await expect(page.locator('#model-list')).toBeVisible();
        await expect(page.locator('#model-list .model-item')).toHaveText([
            'Model One (opencode)',
            'No Limit (opencode)',
            'Broken Model (opencode)'
        ]);
    });

    test('Enter sends the message and the reply appears', async ({ chat }) => {
        const { page } = chat;
        await page.locator('#message-input').fill('hello from the page');
        await page.locator('#message-input').press('Enter');

        await expect(page.locator('.message.user .message-content').last()).toHaveText('hello from the page');
        await expect(page.locator('.message.assistant .answer').last()).toHaveText('Reply to: hello from the page');
        await expect(page.locator('.status')).toHaveCount(0);
    });

    test('the input row stays on screen in a narrow sidebar', async ({ chat }) => {
        const { page } = chat;
        await page.setViewportSize({ width: 260, height: 600 });
        const viewport = page.viewportSize();

        const input = await page.locator('#message-input').boundingBox();
        const send = await page.locator('#send-button').boundingBox();
        expect(input.x).toBeGreaterThanOrEqual(0);
        expect(send.x + send.width).toBeLessThanOrEqual(viewport.width);
        expect(send.y + send.height).toBeLessThanOrEqual(viewport.height);
    });

    test('the history drawer slides in, restores a chat and closes', async ({ chat }) => {
        const { page } = chat;
        await page.locator('#message-input').fill('an earlier question');
        await page.locator('#message-input').press('Enter');
        await expect(page.locator('.message.assistant .answer').last()).toHaveText('Reply to: an earlier question');

        const drawer = page.locator('#history-drawer');
        const viewport = page.viewportSize();
        // Closed, the drawer sits just past the right edge of the sidebar.
        const leftEdge = async () => (await drawer.boundingBox()).x;
        await expect.poll(leftEdge).toBeGreaterThanOrEqual(viewport.width);

        await page.locator('#history-button').click();
        await expect(drawer).toHaveClass(/open/);
        await expect.poll(leftEdge).toBeLessThan(viewport.width);

        await page.locator('#history-list .history-item').first().click();
        await expect(drawer).not.toHaveClass(/open/);
        await expect(page.locator('.message .message-content', { hasText: /^an earlier question$/ })).toBeVisible();
    });
});

test.describe('chat page when the model asks permission', () => {
    test.use({ serverOptions: { askPermission: true } });

    test('a permission request can be allowed from the banner', async ({ chat }) => {
        const { page } = chat;
        await page.locator('#message-input').fill('list the files');
        await page.locator('#message-input').press('Enter');

        const banner = page.locator('#permission-banner');
        await expect(banner).toBeVisible();
        await expect(banner.locator('.permission-question')).toContainText('wants to use bash');
        await expect(banner.locator('.permission-resources')).toHaveText('ls -la');
        await banner.getByRole('button', { name: 'Allow once' }).click();

        await expect(banner).toBeHidden();
        await expect(page.locator('.message.assistant .answer').last()).toContainText('Reply to:');
    });
});

test.describe('chat page with a slow reply', () => {
    test.use({ serverOptions: { replyDelayMs: 4000 } });

    test('Stop shows while a reply runs and ends it early', async ({ chat }) => {
        const { page } = chat;
        const stop = page.locator('#stop-button');
        await expect(stop).toBeHidden();

        await page.locator('#message-input').fill('a long one');
        await page.locator('#message-input').press('Enter');
        await expect(stop).toBeVisible();

        const started = Date.now();
        await stop.click();
        await expect(page.locator('.message.assistant').last()).toContainText('Stopped.');
        expect(Date.now() - started).toBeLessThan(3000);
        await expect(stop).toBeHidden();
        await expect(page.locator('#send-button')).toBeEnabled();
    });
});
