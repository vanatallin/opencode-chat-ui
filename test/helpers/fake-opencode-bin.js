#!/usr/bin/env node
// A stand-in for the `opencode` program, for the tests that start a server from the extension.
// It understands `serve --hostname <host> --port <port>` and takes its password from OPENCODE_SERVER_PASSWORD,
// like the real one. FAKE_OPENCODE_MODE changes what it does:
//   (unset)  serve the fake OpenCode API until it is stopped
//   exit     print an error and exit with code 3
//   hang     run but never listen
const { startFakeOpenCode } = require('./fake-opencode');

const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];

async function main() {
    if (args[0] !== 'serve') {
        console.error(`unexpected arguments: ${args.join(' ')}`);
        process.exit(2);
    }
    const mode = process.env.FAKE_OPENCODE_MODE;
    if (mode === 'exit') {
        console.error('Error: something went wrong starting the server');
        process.exit(3);
    }
    if (mode === 'hang') {
        setInterval(() => undefined, 1000);
        return;
    }
    const server = await startFakeOpenCode({ port: Number(option('--port')), password: process.env.OPENCODE_SERVER_PASSWORD });
    console.log(`opencode server listening on ${server.url}`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
