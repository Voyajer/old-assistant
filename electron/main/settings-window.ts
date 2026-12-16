// Phase 2: the real settings window.
//
// A separate `BrowserWindow` that loads `renderer/settings.html` — a
// schema-driven form over the full `AppConfig` (LLM, agent, context, chats,
// skills, MCP, MCP host, speech, UI, character, setup). It reuses the same
// preload as the main window, so every IPC channel (config:get / config:set,
// speech:status, setup:check, character:*, avatar:pick, …) is available.
//
// The window is created lazily on first open and focused (not duplicated) on
// subsequent opens. Closing it hides it; the next open re-shows the same
// window (its form state is preserved). It is destroyed on app quit.
//
// Two entry points open it:
//  - the native menu (File → Settings… / Edit → Settings…) via
//    `openSettingsWindow()` (wired in index.ts's buildAppMenu);
//  - the main window's top-right gear button via the `settings:open` IPC
//    (a quick-access shortcut, per the plan's "keep it as a quick-access
//    shortcut that opens the real window").

import { BrowserWindow, ipcMain } from 'electron';
import * as path from 'path';

let settingsWin: BrowserWindow | null = null;
let handlersRegistered = false;
/** The main window (set via setMainWindow) — used as the settings window's parent. */
let mainWindow: BrowserWindow | null = null;
/** Flag set on `will-quit` so the close handler allows a real destroy. */
let appQuitting = false;

/** Remember the main window so the settings window can be parented to it. */
export function setMainWindow(w: BrowserWindow | null): void {
  mainWindow = w;
}

/** Allow the settings window to really close on app quit. */
export function setSettingsQuitting(): void {
  appQuitting = true;
}

/**
 * Create (or focus) the settings window. Safe to call repeatedly — only one
 * settings window ever exists.
 */
export function openSettingsWindow(): void {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    return;
  }

  settingsWin = new BrowserWindow({
    width: 760,
    height: 860,
    minWidth: 560,
    minHeight: 480,
    title: 'Settings',
    parent: mainWindow ?? undefined,
    modal: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWin.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'));

  // Closing the window hides it (the form state is preserved); the next
  // open re-shows the same window. On quit, allow a real destroy.
  settingsWin.on('close', (e) => {
    if (!appQuitting) {
      e.preventDefault();
      settingsWin?.hide();
    }
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
  });

  registerHandlers();
}

/**
 * Register the settings-window IPC handlers (once). Both the menu and the
 * main window's gear button route through `openSettingsWindow()`.
 */
function registerHandlers(): void {
  if (handlersRegistered) return;
  handlersRegistered = true;

  // The main window's top-right gear button (quick-access shortcut).
  ipcMain.handle('settings:open', () => {
    openSettingsWindow();
    return true;
  });

  // The settings window's ✕ button (hides it, same as the OS close button).
  ipcMain.handle('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.hide();
    }
    return true;
  });
}
