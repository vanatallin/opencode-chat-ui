// Copies the browser builds of the Markdown renderer and HTML sanitiser into media/vendor,
// so the chat webview can load them from the extension (the webview cannot load scripts from the internet).
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, 'media', 'vendor');

const files = [
    [path.join('node_modules', 'marked', 'lib', 'marked.umd.js'), 'marked.umd.js'],
    [path.join('node_modules', 'dompurify', 'dist', 'purify.min.js'), 'purify.min.js']
];

fs.mkdirSync(target, { recursive: true });
for (const [source, name] of files) {
    fs.copyFileSync(path.join(root, source), path.join(target, name));
}
console.log(`Copied ${files.length} vendor files to media/vendor`);
