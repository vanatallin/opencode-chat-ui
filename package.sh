#!/bin/bash

# Build script for OpenCode Chat UI extension

echo "Building OpenCode Chat UI extension..."

# Install dependencies (if needed)
# npm install

# Compile TypeScript
echo "Compiling TypeScript..."
npm run compile

echo "Build complete!"
echo "To package the extension:"
echo "1. Install vsce: npm install -g vsce"
echo "2. Run: vsce package"
