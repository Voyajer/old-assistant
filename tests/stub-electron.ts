// Test bootstrap: stub Electron's `app` BEFORE any electron/main module is
// loaded. storage.ts calls app.getPath('userData') at module load, which
// throws under plain `node --test` (no Electron runtime). The stub keeps the
// storage layer loadable so agent.ts / llm.ts / config.ts can be imported in
// unit tests. Loaded first via `node --test --import ./dist-tests/tests/stub-electron.js`.

import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

const stubApp = {
  getPath: (_name: string): string =>
    path.join(os.tmpdir(), 'assistant-test-userdata'),
  getVersion: (): string => 'test',
  isReady: (): boolean => true,
};

const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'electron') {
    return { app: stubApp, ipcMain: { handle: () => {}, on: () => {} }, BrowserWindow: class {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};