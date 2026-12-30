/*
 * Load the packages the main process needs from the packaged app, using the
 * packaged runtime. Catches a dependency left out of the package, or one whose
 * new version can no longer be loaded with `require`.
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const [appPath] = process.argv.slice(2);
if (!appPath) throw new Error('Usage: smoke-dependencies.js <app-directory-or-asar>');

const load = (name) => require(require.resolve(name, { paths: [path.join(appPath, 'dist/main')] }));

async function main() {
  for (const name of ['electron-log', 'font-list', 'js-yaml', 'marked', 'qrcode', 'uuid', 'ws']) load(name);

  const { document } = load('linkedom').parseHTML('<html><body><article><p>Readable text</p></article></body></html>');
  assert.equal(typeof load('@mozilla/readability').Readability, 'function');
  assert.equal(document.querySelector('p').textContent, 'Readable text');

  const docx = await load('html-to-docx')('<p>Smoke &amp; test</p>');
  assert.equal(docx.subarray(0, 2).toString(), 'PK', 'Word export must produce a zip container');

  const { cert } = await load('selfsigned').generate([{ name: 'commonName', value: 'whim' }], { keySize: 2048 });
  assert.match(cert, /BEGIN CERTIFICATE/);

  // Voice input; its browser-only runtime is left out of the package.
  const transformers = require.resolve('@huggingface/transformers', { paths: [path.join(appPath, 'dist/main')] });
  assert.equal(typeof require(transformers).pipeline, 'function');

  console.log('dependencies: main-process packages load from the packaged app');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
