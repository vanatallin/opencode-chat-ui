#!/bin/bash

# Build and package the OpenCode Companion extension

set -e

echo "Building OpenCode Companion extension..."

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