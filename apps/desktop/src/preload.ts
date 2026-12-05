import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('desktopWorkspace', {
  read: () => ipcRenderer.sendSync('workspace:read'),
  save: (value: string) => ipcRenderer.sendSync('workspace:save', value),
});
