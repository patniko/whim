const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const platformIndex = args.indexOf('--platform');
const platform = platformIndex === -1 ? process.platform : args[platformIndex + 1];
const buildDirIndex = args.indexOf('--build-dir');
const buildDir = buildDirIndex === -1
  ? path.resolve(__dirname, '..', 'build')
  : path.resolve(args[buildDirIndex + 1]);
const { getCopilotPlatformEntrypoints, getBundledSdkRuntimePaths } = require('../dist/main/copilot-runtime-path');

function sqliteBinary(resourcesDirectory, targetPlatform) {
  return path.join(
    resourcesDirectory, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'prebuilds',
    `${targetPlatform}-${process.arch}.node`,
  );
}

const macDirectory = fs.existsSync(buildDir)
  ? fs.readdirSync(buildDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('mac'))
      .map((entry) => path.join(buildDir, entry.name, 'whim.app'))
      .find((candidate) => fs.existsSync(candidate))
  : undefined;

function findCopilotCli(resourcesDirectory, targetPlatform) {
  const unpackedApp = path.join(resourcesDirectory, 'app.asar.unpacked');
  const candidates = getCopilotPlatformEntrypoints(targetPlatform, process.arch)
    .map((entrypoint) => path.join(unpackedApp, entrypoint.appRelativePath));
  return candidates.find((candidate) => fs.existsSync(candidate));
}

const macResources = macDirectory && path.join(macDirectory, 'Contents', 'Resources');
const winResources = path.join(buildDir, 'win-unpacked', 'resources');
const macCopilotCli = macResources && findCopilotCli(macResources, 'darwin');
const winCopilotCli = findCopilotCli(winResources, 'win32');
const macSdkRuntime = macResources && getBundledSdkRuntimePaths(path.join(macResources, 'app.asar'), 'darwin');
const winSdkRuntime = getBundledSdkRuntimePaths(path.join(winResources, 'app.asar'), 'win32');
const checks = {
  mac: [
    macDirectory && path.join(macDirectory, 'Contents', 'MacOS', 'whim'),
    macResources && path.join(macResources, 'app.asar'),
    macResources && path.join(macResources, 'assets'),
    macResources && sqliteBinary(macResources, 'darwin'),
    macCopilotCli,
    macSdkRuntime && macSdkRuntime.executable,
    macSdkRuntime && macSdkRuntime.library,
  ],
  win: [
    path.join(buildDir, 'win-unpacked', 'whim.exe'),
    path.join(winResources, 'app.asar'),
    path.join(winResources, 'assets'),
    sqliteBinary(winResources, 'win32'),
    winCopilotCli,
    winSdkRuntime.executable,
    winSdkRuntime.library,
  ],
};

if (!checks[platform]) {
  throw new Error(`Unsupported package platform: ${platform}`);
}

const missing = checks[platform].filter((file) => !file || !fs.existsSync(file));
if (missing.length > 0) {
  throw new Error(`Packaged application is missing:\n${missing.join('\n')}`);
}

const copilotCli = platform === 'mac' ? macCopilotCli : winCopilotCli;
const appExecutable = platform === 'mac'
  ? path.join(macDirectory, 'Contents', 'MacOS', 'whim')
  : path.join(buildDir, 'win-unpacked', 'whim.exe');
// The bundled CLI is a native executable; terminal sessions run it directly.
const cliCheck = spawnSync(copilotCli, ['--version'], { encoding: 'utf8' });
if (cliCheck.status !== 0) {
  throw new Error(`Packaged Copilot CLI failed to start:\n${cliCheck.stderr || cliCheck.error}`);
}

const appArchive = path.join(platform === 'mac' ? macResources : winResources, 'app.asar');

/** Run a script with the packaged app's own runtime, as the app itself would. */
function smoke(description, script, target, timeout = 30_000) {
  const result = spawnSync(appExecutable, [path.join(__dirname, script), target], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    timeout,
  });
  if (result.status !== 0) {
    throw new Error(`Packaged ${description} failed:\n${result.stderr || result.error}\n${result.stdout}`);
  }
  console.log(result.stdout.trim());
}

smoke('dependency loading', 'smoke-dependencies.js', appArchive);
smoke('storage worker', 'smoke-storage-worker.js', appArchive);
smoke('renderer graph', 'verify-renderer-assets.js', path.join(appArchive, 'dist'));
smoke('in-process SDK runtime', 'smoke-sdk-runtime.js', appArchive, 45_000);

console.log(`Packaged ${platform} application contains its executable, app.asar, assets, native database module, Copilot CLI, and SDK runtime`);
console.log(cliCheck.stdout.trim());
