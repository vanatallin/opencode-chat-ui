# Changelog

## 0.0.4

- First Marketplace release. Renamed the extension to "Chat for OpenCode", because the previous display name was already taken.
- `serverUrl` and `ollamaUrl` are machine-scoped, so a project's workspace settings can't redirect the chat or the saved password to another server.
- Removed the duplicate "OpenCode: Start Chat" command.
- README: Marketplace installation, and a note that the extension is unofficial.

## 0.0.3

- GitHub release only. The publish to the Marketplace was rejected, so this version was never published there.

## 0.0.2

- Updated dependencies: marked 18, jsdom 31, TypeScript 7 and Node types 26.
- Node.js 24 or newer is now required to build and test.

## 0.0.1

- First release: sidebar chat for OpenCode with model search, chat history, permission requests, question forms, stop button, and session token and cost totals.
- Server password stored in the OS keychain.
