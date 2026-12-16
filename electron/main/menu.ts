// Phase 0: native Electron application menu.
//
// The app previously had NO native menu (the window uses a custom title bar).
// This builds a conventional File / Edit / View / Window menu via
// `Menu.setApplicationMenu`. On Linux the menu bar appears at the top of the
// window (the custom title bar is kept — see the plan's note in 3.4).
//
// Phase 2:
//  - Edit → "Settings…" (and File → Settings…) is wired to `onOpenSettings`,
//    which opens (or focuses) the real settings window (settings-window.ts).
// - File → New Chat / Open Chat… are placeholders.
//
// Phase 3:
//  - Window → one CHECKABLE item per panel (checked = visible). Clicking sends
//    a `panel:toggle` IPC; the renderer calls `Panels.hide/show` and reports
//    the new visibility back via `panel:visibility`, which updates the
//    checkmarks (see `setPanelVisibility`).
//
// The menu is built in index.ts after the window is created.

import { Menu, MenuItem, app } from 'electron';

export interface AppMenuOptions {
  /** Edit → Settings… (and File → Settings…). Phase 2 opens the settings window. */
  onOpenSettings: () => void;
  /** Window/View → toggle a panel by id (sends `panel:toggle` IPC). */
  onTogglePanel: (panelId: string) => void;
  /** The panel ids to expose (e.g. ['terminal','chat','context',...]). */
  panelIds: string[];
  /** File → New Chat (placeholder). */
  onNewChat?: () => void;
  /** File → Open Chat… (placeholder). */
  onOpenChat?: () => void;
  /** View → Reset Layout (delegates to the docking manager's resetLayout). */
  onResetLayout?: () => void;
}

/** Capitalize a panel id for display ('terminal' → 'Terminal'). */
function panelLabel(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

// Phase 3: the Window-menu "Toggle <Panel>" items, keyed by panel id,
// so setPanelVisibility() can update their checkmarks as the renderer reports
// visibility changes.
const panelToggleItems = new Map<string, Electron.MenuItem>();

/**
 * Update the Window-menu checkmarks to reflect panel visibility. Called from
 * index.ts when the renderer reports `panel:visibility`. `map` is
 * { [panelId]: boolean } (true = visible).
 */
export function setPanelVisibility(map: Record<string, boolean>): void {
  for (const [id, item] of panelToggleItems) {
    item.checked = !!map[id];
  }
}

/**
 * Build and install the application menu. Safe to call once at startup (after
 * the main window exists). Rebuilds the full template each time.
 */
export function buildAppMenu(opts: AppMenuOptions): void {
  panelToggleItems.clear();

  // One CHECKABLE show/hide item per panel. Checked = visible.
  // Clicking sends the `panel:toggle` IPC; the renderer calls Panels.hide/show
  // and reports the new state back (panel:visibility), which updates these
  // checkmarks via setPanelVisibility().
  const windowPanelItems: (Electron.MenuItem | Electron.MenuItemConstructorOptions)[] =
    opts.panelIds.map((id) => {
      const item = new MenuItem({
        label: `Toggle ${panelLabel(id)}`,
        type: 'checkbox',
        checked: true, // default visible; corrected on the first report
        click: () => opts.onTogglePanel(id),
      });
      panelToggleItems.set(id, item);
      return item;
    });

  const windowSubmenu: (Electron.MenuItemConstructorOptions | Electron.MenuItem)[] = [
    { role: 'minimize' },
    { role: 'close' },
    { type: 'separator' },
    ...windowPanelItems,
  ];

  const settingsItem: Electron.MenuItemConstructorOptions = {
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: () => opts.onOpenSettings(),
  };

  const template: (Electron.MenuItemConstructorOptions | Electron.MenuItem)[] = [
    // --- File -------------------------------------------------------------
    {
      label: 'File',
      submenu: [
        {
          label: 'New Chat',
          accelerator: 'CmdOrCtrl+N',
          click: () => opts.onNewChat?.(),
        },
        {
          label: 'Open Chat…',
          accelerator: 'CmdOrCtrl+O',
          click: () => opts.onOpenChat?.(),
        },
        { type: 'separator' },
        settingsItem,
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    // --- Edit -------------------------------------------------------------
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        // explicitly asks for Settings in the Edit dropdown.
        settingsItem,
      ],
    },
    // --- View -------------------------------------------------------------
    {
      label: 'View',
      submenu: [
        // One toggle per panel. Phase 3 makes these checkable and
        // wires them to Panels.hide/show; for now they send the IPC.
        ...opts.panelIds.map((id) => ({
          label: panelLabel(id),
          click: () => opts.onTogglePanel(id),
        })),
        { type: 'separator' },
        {
          label: 'Reset Layout',
          click: () => opts.onResetLayout?.(),
        },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    // --- Window -----------------------------------------------------------
    {
      label: 'Window',
      // The submenu mixes constructor options (roles) with live MenuItem
      // instances (the checkable panel toggles). buildFromTemplate accepts
      // both at runtime; the type only names the constructor-options form.
      submenu: windowSubmenu as Electron.MenuItemConstructorOptions[],
    },
    // --- Help (conventional; harmless) ------------------------------------
    {
      role: 'help',
      submenu: [
        {
          label: 'About Assistant',
          click: () => {
            // No-op placeholder for Phase 0; a real about dialog is not in scope.
            console.log('[menu] About Assistant (no-op in Phase 0)');
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Convenience: the default panel ids the app registers (kept in sync with the
 * `Panels.register` calls in renderer.js). Used by index.ts when building the
 * menu so the Window/View menus list every panel.
 */
export const DEFAULT_PANEL_IDS = [
  'terminal',
  'chat',
  'context',
  'thinking',
  'memory',
  'mcp',
  'tasks',
  'timers', // Item 16 (D3): the /timers slash command's panel
  'agents',
];
