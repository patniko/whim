import { app, Menu, type MenuItemConstructorOptions } from 'electron';

/**
 * The shortcuts people expect everywhere, and nothing else: Electron's own menu
 * would also reload, zoom and open developer tools. Windows shows a menu inside
 * each window and has those shortcuts without one, so there whim has none.
 */
export function installAppMenu(): void {
  const developer: MenuItemConstructorOptions[] = app.isPackaged ? [] : [{ role: 'viewMenu' }];
  const items: MenuItemConstructorOptions[] = process.platform === 'darwin' ? [
    { label: 'whim', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    { label: 'Window', submenu: [{ role: 'close' }, { role: 'minimize' }] },
    ...developer,
  ] : developer;
  Menu.setApplicationMenu(items.length ? Menu.buildFromTemplate(items) : null);
}
