// Browser tests for the chat page. They live in test/ui and run with `npm run test:ui`.
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
    testDir: 'test/ui',
    timeout: 60000,
    expect: { timeout: 15000 },
    reporter: [['list']],
    use: {
        browserName: 'chromium',
        headless: true
    }
});
