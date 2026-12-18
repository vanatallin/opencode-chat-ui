# Changelog

## Unreleased

- New **OpenCode: Manage MCP Servers** menu (type `/mcp` in the chat): see server status, sign in and out, connect, disconnect, view resources, add and remove servers.
- Thinking, tool calls and in-between text are folded into one line per reply, which you can click to expand. Restored chats now include them too.
- New command **OpenCode: Start Server** starts a local OpenCode for you, and **OpenCode: Stop Server** stops it. New setting `opencode-chat-ui.opencodePath` for when `opencode` is not on your PATH.
- Fixed chats timing out even after raising `opencode-chat-ui.sendTimeoutSeconds`. The setting now also covers the requests that check on a reply, a slow check no longer ends the chat, and a reply that OpenCode still reports as running is no longer cut off after 10 minutes.

## 0.0.5

- First Marketplace release. Renamed the extension to "OpenCode Companion", because the earlier display names were already taken.
- `serverUrl` and `ollamaUrl` are machine-scoped, so a project's workspace settings can't redirect the chat or the saved password to another server.
- Removed the duplicate "OpenCode: Start Chat" command.
- README: Marketplace installation, and a note that the extension is unofficial.

## 0.0.4, 0.0.3

- GitHub releases only. The Marketplace rejected the display name, so these versions were never published there.

## 0.0.2

- Updated dependencies: marked 18, jsdom 31, TypeScript 7 and Node types 26.
- Node.js 24 or newer is now required to build and test.

## 0.0.1

- First release: sidebar chat for OpenCode with model search, chat history, permission requests, question forms, stop button, and session token and cost totals.
- Server password stored in the OS keychain.
