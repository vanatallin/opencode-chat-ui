#!/bin/bash

# Build and package the Chat for OpenCode extension

set -e

echo "Building Chat for OpenCode extension..."

# Install dependencies
echo "Installing dependencies..."
npm install

# Compile TypeScript
echo "Compiling TypeScript..."
npm run compile

# Package the extension
echo "Packaging extension..."
npm run package

echo "Extension packaged as opencode-chat-ui-0.0.1.vsix"