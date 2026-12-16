// Phase 0: central app storage layout.
//
// All durable app data lives under the app's userData directory
// (on Linux: `~/.config/assistant/`). This module owns every app data
// directory so later phases (chats, skills, characters, attachments) have a
// single, stable place to read/write. Layout:
//
//   ~/.config/assistant/
//     config.json                 (moved out of process.cwd() — see migrateLegacyConfig)
//     permissions.json            (PermissionGate allowlist, see permissions.ts)
// chats/ (one file per chat: metadata + messages)
//     tasks/                      (multi-agent task system: one file per project: tasks/<projectId>.json)
//     agents.json                 (multi-agent agent pool: agents + sampling presets)
// skills/ (skill definitions, <skillName>.md)
// characters/ (character cards + per-card assets/)
//       <cardName>.json
//       <cardName>/assets/
// attachments/ (copied originals + meta + PDF pages)
//       <attachmentId>/
//         original.<ext>
//         meta.json
//         pages/
//     speech-models/              (existing whisper/piper models)
//
// `app.getPath('userData')` is safe to call at module load (before app-ready),
// which is required because config.ts (loaded at module scope in index.ts)
// depends on Storage.configPath.

import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

const root = app.getPath('userData');
const chatsDir = path.join(root, 'chats');
const tasksDir = path.join(root, 'tasks');
const skillsDir = path.join(root, 'skills');
const charactersDir = path.join(root, 'characters');
const attachmentsDir = path.join(root, 'attachments');
const speechModelsDir = path.join(root, 'speech-models');
// Item 36 (D12): per-scope memory graph snapshots (memory/<scope>.json).
const memoryDir = path.join(root, 'memory');

/**
 * The single source of truth for all app data directories. Every path the app
 * persists to is derived from here so the layout stays consistent.
 */
export const Storage = {
  /** Root of all app data: `app.getPath('userData')` (e.g. `~/.config/assistant/`). */
  root,
  chatsDir,
  /** Multi-agent (task system): one JSON file per project (tasks/<projectId>.json). */
  tasksDir,
  skillsDir,
  charactersDir,
  attachmentsDir,
  speechModelsDir,
  /** Item 36: per-scope memory graph snapshots (memory/<scope>.json). */
  memoryDir,
  /** The relocated config.json (was `process.cwd()/config.json`). */
  configPath: path.join(root, 'config.json'),
  /** The legacy PermissionGate allowlist (migrated to command-rules.json; kept for the migration only). */
  permissionsPath: path.join(root, 'permissions.json'),
  /** The PermissionGate's own memory: non-terminal rememberKey allowlist (see permissions.ts). */
  permissionMemoryPath: path.join(root, 'gate-memory.json'),
  /** The terminal approval rework: whole-token ALWAYS/NEVER rules (see command-rules.ts). */
  commandRulesPath: path.join(root, 'command-rules.json'),
  /** The terminal approval rework: deferred (pending) approval requests (see pending-approvals.ts). */
  pendingApprovalsPath: path.join(root, 'pending-approvals.json'),
  /** Multi-agent (agent pool): the single agents.json (agents + sampling presets). */
  agentsPath: path.join(root, 'agents.json'),
  /** ST-style rework: sampling presets (migrated out of agents.json). */
  presetsPath: path.join(root, 'presets.json'),
  /** Timers: the single timers.json (named countdowns/reminders, survive restarts). */
  timersPath: path.join(root, 'timers.json'),

  /** mkdir -p every app data directory (idempotent; call at startup). */
  ensureDirs(): void {
    for (const dir of [root, chatsDir, tasksDir, skillsDir, charactersDir, attachmentsDir, speechModelsDir, memoryDir]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (e) {
        console.warn(`[storage] could not create ${dir}:`, (e as Error).message);
      }
    }
  },

  /** The per-attachment directory: `attachments/<id>/`. */
  attachmentDir: (id: string) => path.join(attachmentsDir, id),
  /** The per-chat file: `chats/<chatId>.json`. */
  chatPath: (id: string) => path.join(chatsDir, `${id}.json`),
  /** The per-project task list file: `tasks/<projectId>.json`. */
  taskPath: (projectId: string) => path.join(tasksDir, `${projectId}.json`),
  /** The per-skill file: `skills/<skillName>.md`. */
  skillPath: (name: string) => path.join(skillsDir, `${name}.md`),
  /** The per-character card file: `characters/<cardName>.json`. */
  characterPath: (name: string) => path.join(charactersDir, `${name}.json`),
  /** The per-character assets dir: `characters/<cardName>/assets/`. */
  characterAssetsDir: (name: string) => path.join(charactersDir, name, 'assets'),
  /** Item 36: the per-scope memory snapshot file: `memory/<scope>.json`. */
  memoryPath: (scope: string) => path.join(memoryDir, `${scope}.json`),
};

/**
 * Resolve a path under the storage root from one or more segments.
 * e.g. `storagePath('chats', 'abc.json')` → `<root>/chats/abc.json`.
 */
export function storagePath(...segments: string[]): string {
  return path.join(root, ...segments);
}

/**
 * Ensure all app data directories exist. Alias for `Storage.ensureDirs()`
 * (exported as a named helper so callers can import it directly).
 */
export function ensureStorageDirs(): void {
  Storage.ensureDirs();
}

/**
 * One-time migration: the legacy `config.json` lived in `process.cwd()` (the
 * project directory), which is fragile (it breaks if the app is launched from
 * a different cwd). If a legacy config exists and the new location does not,
 * copy it (the original is left in place — never deleted). This runs before
 * the first `loadConfig()` so the relocated config is picked up immediately.
 */
let configMigrationRan = false;
export function migrateLegacyConfig(): void {
  if (configMigrationRan) return;
  configMigrationRan = true;
  const legacy = path.join(process.cwd(), 'config.json');
  const target = Storage.configPath;
  try {
    if (fs.existsSync(legacy) && !fs.existsSync(target)) {
      fs.mkdirSync(root, { recursive: true });
      fs.copyFileSync(legacy, target);
      console.log(
        `[storage] migrated config.json from ${legacy} to ${target} (original left in place)`
      );
    }
  } catch (e) {
    console.warn('[storage] config.json migration failed:', (e as Error).message);
  }
}

/** Metadata persisted alongside a copied attachment (see copyAttachmentToStorage). */
export interface AttachmentMeta {
  /** The attachment kind ('image' | 'pdf' | 'text'). */
  kind: string;
  /** The original file name. */
  name: string;
  /** Size in bytes. */
  size: number;
  /** Optional preview data URL (images / PDF page-1). */
  previewUrl?: string;
  /** Epoch ms when the attachment was added. */
  addedAt: number;
  /** The source path the file was copied from. */
  source: string;
}

/**
 * Copy a file into `attachments/<id>/` so it survives the source being
 * deleted (foundation for the character-card / attachment features). Creates the per-attachment
 * directory (including `pages/` for rendered PDF pages), copies the original
 * to `original<ext>`, and writes `meta.json`. Returns the stored paths.
 *
 * This is a pure storage helper — the character-card / attachment features
 * that consume it come in later phases.
 */
export function copyAttachmentToStorage(
  id: string,
  sourcePath: string,
  meta: Partial<AttachmentMeta> = {}
): { dir: string; originalPath: string; metaPath: string } {
  const dir = Storage.attachmentDir(id);
  fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });

  const ext = path.extname(sourcePath) || '';
  const originalPath = path.join(dir, `original${ext}`);
  fs.copyFileSync(sourcePath, originalPath);

  const stat = fs.statSync(sourcePath);
  const full: AttachmentMeta = {
    kind: meta.kind ?? '',
    name: meta.name ?? path.basename(sourcePath),
    size: meta.size ?? stat.size,
    previewUrl: meta.previewUrl,
    addedAt: meta.addedAt ?? Date.now(),
    source: sourcePath,
  };
  const metaPath = path.join(dir, 'meta.json');
  fs.writeFileSync(metaPath, JSON.stringify(full, null, 2) + '\n', 'utf8');

  return { dir, originalPath, metaPath };
}
