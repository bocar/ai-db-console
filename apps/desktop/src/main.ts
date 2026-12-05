import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { app, BrowserWindow, ipcMain, dialog, safeStorage, utilityProcess } from 'electron';
import type { UtilityProcess } from 'electron';

let backend: UtilityProcess | undefined;
let window: BrowserWindow | undefined;
let quitting = false;

function fail(message: string) {
  dialog.showErrorBox('AI DB Console', message);
  app.quit();
}

function start() {
  const token = randomUUID();
  backend = utilityProcess.fork(join(app.getAppPath(), 'dist', 'server', 'index.mjs'), [], {
    env: { ...process.env, AI_DB_DESKTOP_TOKEN: token, AI_DB_DATA_DIR: join(app.getPath('userData'), 'data') },
    serviceName: 'AI DB Console Backend',
  });
  backend.on('message', async (message: { origin?: string; id?: string; operation?: string; value?: string }) => {
    if (message.origin) {
      const origin = message.origin;
      window = new BrowserWindow({ title: 'AI DB Console', width: 1440, height: 900, minWidth: 760, minHeight: 560, show: false,
        webPreferences: { preload: join(app.getAppPath(), 'dist/desktop/preload.cjs'), partition: 'aidb-console', nodeIntegration: false, contextIsolation: true, sandbox: true } });
      const statePath = join(app.getPath('userData'), 'workspace.json');
      const allowed = (event: Electron.IpcMainEvent) => event.sender === window?.webContents &&
        event.senderFrame === event.sender.mainFrame && new URL(event.senderFrame.url).origin === origin;
      ipcMain.on('workspace:read', event => {
        try {
          event.returnValue = allowed(event) ? readFileSync(statePath, 'utf8') : null;
        } catch (error) {
          event.returnValue = (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
        }
      });
      ipcMain.on('workspace:save', (event, value) => {
        try {
          if (!allowed(event) || typeof value !== 'string' || value.length > 8_000_000) throw Error();
          const temp = statePath + '.' + randomUUID();
          writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
          renameSync(temp, statePath);
          event.returnValue = true;
        } catch { event.returnValue = false; }
      });
      window.webContents.on('will-prevent-unload', () => {
        quitting = false;
        dialog.showMessageBoxSync({ type: 'info', message: '数据库变更执行中，请等待完成后再退出。' });
      });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (event, target) => { if (new URL(target).origin !== origin) event.preventDefault(); });
      window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      window.once('ready-to-show', () => window?.show());
      try {
        await window.webContents.session.cookies.set({ url: origin, name: 'aidb_session', value: token, httpOnly: true, sameSite: 'strict' });
        await window.loadURL(origin);
      } catch { fail('无法打开本地工作台。'); }
      return;
    }
    if (message.id && message.value !== undefined) {
      let value: string | undefined;
      try {
        if (safeStorage.isEncryptionAvailable()) {
          if (message.operation === 'seal') value = safeStorage.encryptString(message.value).toString('base64');
          if (message.operation === 'open') value = safeStorage.decryptString(Buffer.from(message.value, 'base64'));
        }
      } catch { /* The backend reports the operation failure. */ }
      backend?.postMessage({ id: message.id, value });
    }
  });
  backend.once('exit', () => { if (!quitting) fail('本地服务已退出，请重新打开应用。'); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { window?.restore(); window?.focus(); });
  app.whenReady().then(start).catch(() => fail('本地服务启动失败。'));
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { quitting = true; backend?.kill(); });
}
