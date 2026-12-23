import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, protocol, screen, session } from 'electron';
import { databaseFile, FORMER_NAMES } from '../shared/data-files.ts';
import { Background } from './background.ts';
import { EngineProcess } from './engine-process.ts';
import { followSettings } from './follow-settings.ts';
import { registerIpc } from './ipc.ts';
import { firstLanguage, inKorean, setLanguage } from './language.ts';
import { SecretVault } from './secret-vault.ts';
import { runSelfCheck } from './self-check.ts';

const DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
// Nobody sees this. It keeps the first name, because what the UI remembers belongs to its origin.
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
// Where the app was in use under a former name, that folder stays in use.
const NAME = app.getName();
if (dataArg) app.setPath('userData', dataArg);
else if (!existsSync(join(app.getPath('userData'), 'inloop.db'))) {
  const folder = (name: string) => join(app.getPath('appData'), name);
  const former = FORMER_NAMES.find((n) => existsSync(join(folder(n.folder), n.database)));
  if (former) {
    app.setPath('userData', folder(former.folder));
    // macOS and GNOME look up the key for the passwords by this name, and do so before `ready`.
    app.setName(former.folder);
  }
}

// Two windows on one database would start two engines that fight over the same ports.
if (!app.requestSingleInstanceLock()) app.quit();
else void start();

async function start() {
  await app.whenReady();
  app.setName(NAME);
  const vault = new SecretVault();
  // Not for a folder that was chosen on purpose, such as the one of a check.
  const old = join(app.getPath('appData'), 'MES Integration Workbench', 'workbench.db');
  const engine = new EngineProcess([app.getPath('userData'), dataArg ? '' : old, firstLanguage()], vault);
  engine.oldDataLeft = (reason) => tellOldDataLeft(old, reason);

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
  // Title bar, menus and dialogs follow too, and so does what the UI hears about the system.
  nativeTheme.themeSource = 'dark';
  followSettings(engine, (s) => {
    nativeTheme.themeSource = s.theme;
    setLanguage(s.language);
  });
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

function tellOldDataLeft(old: string, reason: string) {
  const ko = inKorean();
  const mine = databaseFile(app.getPath('userData'));
  void dialog.showMessageBox({
    type: 'warning',
    message: ko
      ? '이전 버전의 자료를 가져오지 못했습니다.'
      : 'The data of the previous version could not be taken over.',
    detail: ko
      ? `새 자료로 시작합니다. 이전 파일은 그대로 있습니다.\n${old}\n\n원인: ${reason}\n\n다시 시도하려면 앱을 끝내고 다음 파일을 다른 곳으로 옮긴 뒤 다시 시작하세요.\n${mine}`
      : `InLoop starts with new data. The old file is unchanged.\n${old}\n\nReason: ${reason}\n\nTo try again, quit, move this file elsewhere and start again.\n${mine}`,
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
  // A small or scaled screen has less room than the first size asks for.
  const room = screen.getPrimaryDisplay().workAreaSize;
  const window = new BrowserWindow({
    width: Math.min(1480, room.width),
    height: Math.min(940, room.height),
    minWidth: 800,
    minHeight: 560,
    show: false,
    title: 'InLoop',
    // Windows and macOS take it from the app itself.
    ...(process.platform === 'linux' && { icon: join(import.meta.dirname, '../../build/icon.png') }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101617' : '#f4f8f8',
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
    const ko = inKorean();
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
