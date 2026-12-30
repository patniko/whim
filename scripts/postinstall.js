/*
 * macOS only shows the microphone prompt for a signed app with the right
 * entitlement, so the development copy of Electron is re-signed after install.
 *
 * Electron 42+ no longer downloads its binary during `npm install`; fetch it
 * first so there is something to sign. Other platforms fetch it on first run.
 */
const { execFileSync } = require('child_process');
const path = require('path');

if (process.platform === 'darwin') {
  const root = path.join(__dirname, '..');
  const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: 'inherit' });
  run(process.execPath, [require.resolve('electron/install.js')]);
  run('bash', [path.join(__dirname, 'codesign-dev.sh')]);
} else {
  console.log('[codesign] Skipping: not macOS');
}
