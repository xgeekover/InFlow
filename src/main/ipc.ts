import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { EVENT_NAMES, type IpcResult, REQUESTS, type RequestName, type Responses } from '../shared/ipc.ts';
import { AppError, toWireError } from '../shared/rpc.ts';
import type { EngineProcess } from './engine-process.ts';
import type { SecretVault } from './secret-vault.ts';

type Input<K extends RequestName> = import('zod').output<(typeof REQUESTS)[K]>;
type Local = {
  [K in
    | 'secret.save'
    | 'secret.remove'
    | 'secret.status'
    | 'report.export'
    | 'plugin.install'
    | 'files.choose']: (
    input: Input<K>,
  ) => Promise<Responses[K]> | Responses[K];
};

/** The only door between the UI and the rest: known names, checked senders, checked payloads. */
export function registerIpc(engine: EngineProcess, vault: SecretVault, isTrusted: (url: string) => boolean): void {
  const local: Local = {
    'secret.status': () => vault.status(),
    'secret.save': async ({ id, label, value }) => {
      const sealed = vault.seal(id, value);
      if (sealed.ciphertext) await engine.call('saveSecret', { id: sealed.id, label, ciphertext: sealed.ciphertext });
      return { id: sealed.id };
    },
    'secret.remove': async (input) => {
      vault.forget(input.id);
      return engine.call('request', { name: 'secret.remove', input });
    },
    'report.export': async ({ runId, format, language }) => {
      const { run } = await engine.call<Responses['run.get']>('request', { name: 'run.get', input: { runId } });
      const stamp = new Date(run.startedAt).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
      const name = `${run.scenarioName.replace(/[\\/:*?"<>|\n]/g, '_').slice(0, 60)}-${stamp}.${format}`;
      const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const options = {
        defaultPath: name,
        filters: [{ name: format === 'html' ? 'HTML' : 'Excel', extensions: [format] }],
      };
      const { canceled, filePath } = await (window
        ? dialog.showSaveDialog(window, options)
        : dialog.showSaveDialog(options));
      if (canceled || !filePath) return { path: null };
      await engine.call('exportReport', { runId, format, language, path: filePath });
      return { path: filePath };
    },
    'files.choose': async () => {
      const path = await chooseFolder();
      return path === null
        ? engine.call('request', { name: 'settings.get', input: null })
        : engine.call('setFilesRoot', path);
    },
    'plugin.install': async () => {
      const path = await chooseFolder();
      if (path === null) return null;
      const ko = app.getLocale().startsWith('ko');
      const options = {
        type: 'warning' as const,
        message: ko ? '이 plugin을 설치할까요?' : 'Install this plugin?',
        detail: ko
          ? `${path}\n\nPlugin의 코드는 이 앱과 같은 권한으로 실행되어 파일과 네트워크에 접근할 수 있습니다. 만든 곳을 믿을 수 있을 때만 설치하세요. 설치한 뒤에도 켜기 전에는 실행되지 않습니다.`
          : `${path}\n\nThe code of a plugin runs with the same rights as this app and can reach files and the network. Install it only if you trust where it comes from. It does not run until you switch it on.`,
        buttons: ko ? ['취소', '설치'] : ['Cancel', 'Install'],
        defaultId: 0,
        cancelId: 0,
      };
      const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
      return response === 1 ? engine.call('installPlugin', path) : null;
    },
  };

  const chooseFolder = async (): Promise<string | null> => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options = { properties: ['openDirectory' as const, 'createDirectory' as const] };
    const { canceled, filePaths } = await (window
      ? dialog.showOpenDialog(window, options)
      : dialog.showOpenDialog(options));
    return canceled ? null : (filePaths[0] ?? null);
  };

  ipcMain.handle('flowcraft', async (event, name: unknown, input: unknown): Promise<IpcResult<unknown>> => {
    try {
      const frame = event.senderFrame;
      if (!frame || frame !== event.sender.mainFrame || !isTrusted(frame.url))
        throw new AppError('forbidden', 'The request did not come from the app');
      if (typeof name !== 'string' || !Object.hasOwn(REQUESTS, name))
        throw new AppError('unknownRequest', 'Unknown request');
      const parsed = REQUESTS[name as RequestName].safeParse(input);
      if (!parsed.success)
        throw new AppError(
          'invalidInput',
          'The request is not valid',
          parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
        );
      const handler = Object.hasOwn(local, name) ? local[name as keyof Local] : null;
      const data = handler
        ? await handler(parsed.data as never)
        : await engine.call('request', { name, input: parsed.data });
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: toWireError(e) };
    }
  });

  engine.onEvent((name, data) => {
    if (!EVENT_NAMES.includes(name)) return;
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed()) window.webContents.send(`flowcraft:${name}`, data);
  });
}
