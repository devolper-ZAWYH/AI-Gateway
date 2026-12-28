// Builds AI Gate from this folder, installs it for the current user, adds it
// to the Start menu and desktop (Windows) or the Dock (macOS), and opens it.
// Run `npm ci` first, then `npm run setup`.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version, productName } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const outputDir = path.join(root, 'release-builds');
// The Windows installer tools cannot open files past 260 characters; the deepest one here needs about 100.
const MAX_WINDOWS_ROOT_LENGTH = 150;

const fail = message => {
  console.error(`\nSetup stopped: ${message}`);
  process.exit(1);
};

const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options });

/** Runs a command whose failure does not matter, and returns what it printed. */
const tryRun = (command, args) => {
  try {
    return execFileSync(command, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    return '';
  }
};

/** Runs a project tool with Node directly, so it works the same in every shell. */
const runTool = (script, args, env = {}) =>
  run(process.execPath, [path.join(root, 'node_modules', script), ...args], { env: { ...process.env, ...env } });

const build = target => {
  console.log('\nBuilding the app...');
  runTool('typescript/bin/tsc', ['-p', 'tsconfig.electron.json']);
  runTool('typescript/bin/tsc', ['-p', 'tsconfig.preload.json']);
  runTool('vite/bin/vite.js', ['build'], { NODE_ENV: 'production', ELECTRON: 'true' });
  // Installed right away on this computer, so skip the slow compression used for downloads
  runTool('electron-builder/cli.js', [...target, `--${process.arch}`, '-c.compression=store', '--publish', 'never'], {
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  });
};

const setupWindows = () => {
  build(['--win', 'nsis']);

  console.log('\nInstalling...');
  // Silent, per-user install. The installer adds the Start menu and desktop shortcuts.
  run(path.join(outputDir, `${productName}-Setup-${version}-${process.arch}.exe`), ['/S']);

  const programs = path.join(process.env.LOCALAPPDATA, 'Programs');
  const app = ['ai-gate', productName]
    .map(folder => path.join(programs, folder, `${productName}.exe`))
    .find(file => fs.existsSync(file));
  if (!app) fail(`the installer finished, but ${productName} was not found in ${programs}.`);

  const shortcut = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${productName}.lnk`);
  if (!fs.existsSync(shortcut)) fail('the app was installed, but its Start menu shortcut is missing.');

  spawn(app, [], { detached: true, stdio: 'ignore' }).unref();
  console.log(`\nInstalled: ${app}`);
  console.log('Added: Start menu and desktop shortcuts');
  console.log('TASKBAR_PIN_NEEDED: Windows does not let programs pin themselves to the taskbar.');
  console.log(`Right-click the open ${productName} icon in the taskbar and choose "Pin to taskbar".`);
};

const isWritable = folder => {
  try {
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const addToDock = app => {
  // The Dock stores either a plain path or a percent-encoded file URL
  const dockApps = tryRun('defaults', ['read', 'com.apple.dock', 'persistent-apps']);
  if (dockApps.includes(app) || dockApps.includes(encodeURI(app))) return;

  run('defaults', ['write', 'com.apple.dock', 'persistent-apps', '-array-add',
    '<dict><key>tile-data</key><dict><key>file-data</key><dict>'
    + `<key>_CFURLString</key><string>${app}</string><key>_CFURLStringType</key><integer>0</integer>`
    + '</dict></dict></dict>']);
  tryRun('killall', ['Dock']);
};

const setupMac = () => {
  build(['--mac', 'dir']);

  const built = ['mac-arm64', 'mac']
    .map(folder => path.join(outputDir, folder, `${productName}.app`))
    .find(folder => fs.existsSync(folder));
  if (!built) fail(`the build finished, but ${productName}.app was not found in ${outputDir}.`);

  console.log('\nInstalling...');
  const applications = isWritable('/Applications') ? '/Applications' : path.join(os.homedir(), 'Applications');
  const app = path.join(applications, `${productName}.app`);
  fs.mkdirSync(applications, { recursive: true });
  tryRun('pkill', ['-x', productName]);
  fs.rmSync(app, { recursive: true, force: true });
  run('ditto', [built, app]);
  // Apple silicon only runs signed apps; a local signature is enough on the Mac that built it.
  run('codesign', ['--force', '--deep', '--sign', '-', app]);

  addToDock(app);
  run('open', [app]);
  console.log(`\nInstalled: ${app}`);
  console.log('Added: Dock');
};

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) fail(`Node.js 22.12 or newer is needed; this is ${process.version}.`);
if (!fs.existsSync(path.join(root, 'node_modules', 'electron-builder'))) fail('run "npm ci" first.');

if (process.platform === 'win32' && root.length > MAX_WINDOWS_ROOT_LENGTH) {
  fail(`this folder's path is too long for the installer tools. Move the project to your home folder: ${path.join(os.homedir(), 'AI-Gateway')}`);
}

try {
  if (process.platform === 'win32') setupWindows();
  else if (process.platform === 'darwin') setupMac();
  else fail('this setup supports Windows and macOS.');
} catch (error) {
  fail(`${error.message}\nThe cause is in the output above.`);
}
