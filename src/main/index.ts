import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, Menu, net, protocol, session } from 'electron';
import { Background } from './background.ts';
import { EngineProcess } from './engine-process.ts';
import { registerIpc } from './ipc.ts';
import { SecretVault } from './secret-vault.ts';
import { runSelfCheck } from './self-check.ts';

const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const ORIGIN = 'app://flowcraft';
const RENDERER = join(import.meta.dirname, '../renderer');

// Nothing on disk is reachable except the UI's own files, and nothing on the network at all.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  // React Flow positions nodes with inline styles.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }]);

// Chromium would otherwise look for updates and dictionaries on Google's servers.
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-background-networking');

const selfCheck = process.argv.find((a) => a.startsWith('--self-check='))?.slice('--self-check='.length);
const dataArg = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);
if (dataArg) app.setPath('userData', dataArg);

// Two windows on one database would start two engines that fight over the same ports.
if (!app.requestSingleInstanceLock()) app.quit();
else void start();

async function start() {
  await app.whenReady();
  const vault = new SecretVault();
  const args = [app.getPath('userData')];
  // Not for a folder that was chosen on purpose, such as the one of a check.
  if (!dataArg) args.push(join(app.getPath('appData'), 'MES Integration Workbench', 'workbench.db'));
  const engine = new EngineProcess(args, vault);

  if (selfCheck) {
    app.exit(await runSelfCheck(engine, vault, selfCheck));
    return;
  }

  serveUi();
  lockDown();
  Menu.setApplicationMenu(
    process.platform === 'darwin'
      ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
      : null,
  );
  registerIpc(engine, vault, isTrusted);
  createWindow();
  engine.start();
  const tray = new Background(engine, () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) window.show();
    else createWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (!window) return createWindow();
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on('window-all-closed', () => {
    // On macOS an app without windows stays anyway.
    if (process.platform !== 'darwin' && !tray.keepRunning()) app.quit();
  });
  let stopped = false;
  // Not `before-quit`: the user may still decide to stay because of unsaved changes.
  app.on('will-quit', (event) => {
    if (stopped) return;
    // Connections are closed and results are written before the app goes away.
    event.preventDefault();
    void engine.stop().finally(() => {
      stopped = true;
      app.quit();
    });
  });
}

function isTrusted(url: string): boolean {
  return DEV_URL ? url.startsWith(DEV_URL) : new URL(url).origin === ORIGIN || url.startsWith(`${ORIGIN}/`);
}

function serveUi() {
  protocol.handle('app', async (request) => {
    const { host, pathname } = new URL(request.url);
    const file = join(RENDERER, decodeURIComponent(pathname === '/' ? '/index.html' : pathname));
    if (host !== 'flowcraft' || !file.startsWith(RENDERER)) return new Response(null, { status: 404 });
    const response = await net.fetch(pathToFileURL(file).toString()).catch(() => new Response(null, { status: 404 }));
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', CSP);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  });
}

function lockDown() {
  // Otherwise Chromium downloads a dictionary from Google's servers, even with no text to check.
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.setSpellCheckerLanguages([]);
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(permission === 'clipboard-sanitized-write'),
  );
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission) => permission === 'clipboard-sanitized-write',
  );
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'FlowCraft',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  window.once('ready-to-show', () => window.show());
  window.webContents.on('will-prevent-unload', (event) => {
    const ko = app.getLocale().startsWith('ko');
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      message: ko ? '저장하지 않은 변경이 있습니다.' : 'You have unsaved changes.',
      buttons: ko ? ['계속 편집', '버리고 닫기'] : ['Keep editing', 'Discard and close'],
      defaultId: 0,
      cancelId: 0,
    });
    // Here preventing the event means closing anyway.
    if (choice === 1) event.preventDefault();
  });
  void window.loadURL(DEV_URL ?? `${ORIGIN}/index.html`);
}
