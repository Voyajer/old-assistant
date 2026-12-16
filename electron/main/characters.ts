// ST-style rework: the unified character store.
//
// One chara_card_v2 file per character at `characters/<name>.json` (the same
// layout SillyTavern uses), with app-specific runtime settings in the card's
// `data.extensions.assistant` block (AssistantExt, see shared/types.ts).
// This replaces both the old global character card AND the agents.json pool:
// after migration there is exactly one source of truth per character.
//
// Per-character tool permissions are KEPT: `allowedTools` restricts the tool
// registry for this character only (undefined/empty = full registry in user
// chats), and `autoApprovedTools` auto-approves gated tools for this
// character only (the PermissionGate checks them per agent).
//
// Also holds PresetStore: sampling presets migrated out of agents.json into
// their own file (`presets.json`).
//
// All methods are synchronous and safe to call before Storage.ensureDirs()
// has run (each write creates its dir), matching chat-store.ts / agents.ts.

import * as fs from 'fs';
import * as path from 'path';
import {
  AssistantExt,
  CharacterCard,
  CharacterRecord,
  CharacterSummary,
  SamplingPreset,
} from '../shared/types';
import { loadCharacterCard, saveCharacterCard, copyCharacterAssets } from './personality';
import { Storage } from './storage';

/** Names that can never be used as a character (reserved aliases). */
export const RESERVED_CHARACTER_NAMES = ['main', 'user'];

/** The default talkativeness (ST default: 0.5). */
const DEFAULT_TALKATIVENESS = 0.5;

/** True when `name` is a valid character name (non-empty, no separators). */
export function isValidCharacterName(name: string): boolean {
  const n = (name ?? '').trim();
  if (!n) return false;
  if (/[\\/]/.test(n)) return false;
  if (RESERVED_CHARACTER_NAMES.includes(n.toLowerCase())) return false;
  return true;
}

/** Apply defaults to a raw extensions.assistant object (tolerant of garbage). */
function normalizeAssistantExt(raw: unknown): AssistantExt {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const out: AssistantExt = { spawnable: !!r.spawnable };
  if (typeof r.model === 'string' && r.model.trim()) out.model = r.model.trim();
  if (Array.isArray(r.allowedTools)) {
    out.allowedTools = r.allowedTools.filter((t): t is string => typeof t === 'string');
  }
  if (typeof r.samplingPreset === 'string' && r.samplingPreset.trim()) {
    out.samplingPreset = r.samplingPreset.trim();
  }
  if (Array.isArray(r.autoApprovedTools)) {
    out.autoApprovedTools = r.autoApprovedTools.filter((t): t is string => typeof t === 'string');
  }
  // Fix 4: per-agent TTS voice (empty = global default).
  if (typeof r.voice === 'string' && r.voice.trim()) out.voice = r.voice.trim();
  if (typeof r.talkativeness === 'number' && Number.isFinite(r.talkativeness)) {
    out.talkativeness = Math.min(1, Math.max(0, r.talkativeness));
  } else {
    out.talkativeness = DEFAULT_TALKATIVENESS;
  }
  return out;
}

/** Read the avatar file (if any) as a data URL for grid rendering. */
function readAvatarDataUrl(name: string, card: CharacterCard): string | undefined {
  // Prefer the durable copied asset in the card's assets dir.
  const assetsDir = Storage.characterAssetsDir(name);
  try {
    if (fs.existsSync(assetsDir)) {
      for (const f of fs.readdirSync(assetsDir)) {
        if (!f.startsWith('avatar')) continue;
        const p = path.join(assetsDir, f);
        const b64 = fs.readFileSync(p).toString('base64');
        const ext = path.extname(f).toLowerCase();
        const mime =
          ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
          : ext === '.gif' ? 'image/gif'
          : ext === '.webp' ? 'image/webp'
          : ext === '.svg' ? 'image/svg+xml'
          : ext === '.bmp' ? 'image/bmp'
          : 'image/png';
        return `data:${mime};base64,${b64}`;
      }
    }
  } catch {
    /* fall through to the raw card field */
  }
  // Fallback: the raw field when it is already a data URL.
  if (card.avatar && card.avatar.startsWith('data:')) return card.avatar;
  return undefined;
}

/** Build a cheap grid summary from a full record. */
function toSummary(rec: CharacterRecord): CharacterSummary {
  const desc = rec.card.description || rec.card.personality || '';
  return {
    name: rec.name,
    description: desc.length > 140 ? `${desc.slice(0, 140)}…` : desc,
    tags: rec.card.tags ?? [],
    avatar: readAvatarDataUrl(rec.name, rec.card),
    spawnable: rec.assistant.spawnable,
  };
}

/**
 * The character store: one chara_card_v2 file per character under
 * `characters/`. Lenient like loadCharacterCard — a corrupt card is skipped
 * (with a warning), never fatal.
 */
export class CharacterStore {
  /** Every character, sorted by name (case-insensitive). Corrupt files skipped. */
  list(): CharacterSummary[] {
    let files: string[];
    try {
      files = fs.readdirSync(Storage.charactersDir);
    } catch {
      return []; // characters dir missing (fresh install) — none yet
    }
    const out: CharacterSummary[] = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const rec = this.get(f.slice(0, -'.json'.length));
      if (rec) out.push(toSummary(rec));
    }
    out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return out;
  }

  /** True when a character with this exact name exists. */
  has(name: string): boolean {
    return fs.existsSync(Storage.characterPath(name));
  }

  /** Load one character (card + assistant ext with defaults applied), or null. */
  get(name: string): CharacterRecord | null {
    const p = Storage.characterPath(name);
    if (!fs.existsSync(p)) return null;
    const card = loadCharacterCard(p);
    if (!card) return null;
    const ext = normalizeAssistantExt(card.extensions?.assistant);
    // The file stem is the identity; a missing data.name falls back to it.
    if (!card.name) card.name = name;
    return { name, card, assistant: ext };
  }

  /**
   * Insert or update a character (matched by name). Validates the name and
   * rejects collisions with reserved names. Copies any data-URL avatar into
   * the durable assets dir before saving. Returns the saved record, or null
   * on validation failure / write error.
   */
  upsert(rec: CharacterRecord): CharacterRecord | null {
    const name = (rec?.name ?? '').trim();
    if (!isValidCharacterName(name)) return null;
    // Case-insensitive uniqueness against the other files on disk.
    for (const s of this.list()) {
      if (s.name.toLowerCase() === name.toLowerCase() && s.name !== name) return null;
    }
    const card: CharacterCard = { ...rec.card };
    if (!card.name) card.name = name;
    // Persist the assistant ext inside the card's extensions block.
    card.extensions = { ...(card.extensions ?? {}), assistant: rec.assistant };
    // Make any data-URL avatar durable before saving (mutates card).
    copyCharacterAssets(name, card);
    const ok = saveCharacterCard(Storage.characterPath(name), card);
    if (!ok) return null;
    return { name, card, assistant: rec.assistant };
  }

  /**
   * Delete a character (card file + assets dir). Returns the ids of chats
   * that still reference this character by name (their stamped message names
   * remain; avatars fall back to initials). Never throws.
   */
  remove(name: string): { referencedBy: string[] } {
    const referencedBy = this.chatsReferencing(name);
    try {
      fs.rmSync(Storage.characterPath(name), { force: true });
      fs.rmSync(Storage.charactersDir + '/' + name, { recursive: true, force: true });
    } catch (e) {
      console.warn(`[characters] failed to remove ${name}:`, (e as Error).message);
    }
    return { referencedBy };
  }

  /**
   * Rename a character: move the card file + assets dir, then rewrite every
   * chat file that references the old name (participants[], group.order,
   * group.muted, characterId). Each chat file is backed up before rewrite
   * (atomic tmp+rename is the ChatStore convention; we write directly because
   * saveChat skips empty chats). Returns true on success.
   */
  rename(oldName: string, newName: string): boolean {
    if (!this.has(oldName)) return false;
    if (!isValidCharacterName(newName)) return false;
    for (const s of this.list()) {
      if (s.name.toLowerCase() === newName.toLowerCase()) return false; // collision
    }
    try {
      fs.mkdirSync(Storage.charactersDir, { recursive: true });
      fs.renameSync(Storage.characterPath(oldName), Storage.characterPath(newName));
      const oldAssets = path.join(Storage.charactersDir, oldName);
      const newAssets = path.join(Storage.charactersDir, newName);
      if (fs.existsSync(oldAssets) && !fs.existsSync(newAssets)) {
        fs.renameSync(oldAssets, newAssets);
      } else if (fs.existsSync(oldAssets)) {
        fs.rmSync(oldAssets, { recursive: true, force: true });
      }
    } catch (e) {
      console.warn(`[characters] rename ${oldName} → ${newName} failed:`, (e as Error).message);
      return false;
    }
    // Rewrite every referencing chat file.
    let files: string[];
    try {
      files = fs.readdirSync(Storage.chatsDir);
    } catch {
      return true; // no chats dir — nothing to rewrite
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(Storage.chatsDir, f);
      try {
        const raw = fs.readFileSync(p, 'utf8');
        let chat: Record<string, unknown>;
        try {
          chat = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue; // corrupt file — leave it alone (quarantine handles it later)
        }
        if (!this.chatReferences(chat, oldName)) continue;
        this.rewriteChatRefs(chat, oldName, newName);
        const backup = `${p}.pre-rename-${Date.now()}`;
        fs.copyFileSync(p, backup); // back up before rewrite (never delete)
        const tmp = `${p}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(chat, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, p);
      } catch (e) {
        console.warn(`[characters] could not rewrite chat ${f} for rename:`, (e as Error).message);
      }
    }
    return true;
  }

  /** The ids of chats referencing this character name (participants/group/characterId). */
  chatsReferencing(name: string): string[] {
    let files: string[];
    try {
      files = fs.readdirSync(Storage.chatsDir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const chat = JSON.parse(fs.readFileSync(path.join(Storage.chatsDir, f), 'utf8'));
        if (this.chatReferences(chat, name)) out.push(f.slice(0, -'.json'.length));
      } catch {
        /* corrupt file — skip */
      }
    }
    return out;
  }

  /** True when the parsed chat references `name` in any membership field. */
  private chatReferences(chat: Record<string, unknown>, name: string): boolean {
    const participants = Array.isArray(chat.participants) ? (chat.participants as string[]) : [];
    if (participants.includes(name)) return true;
    if (chat.characterId === name) return true;
    const g = (chat.group ?? {}) as Record<string, unknown>;
    const order = Array.isArray(g.order) ? (g.order as string[]) : [];
    if (order.includes(name)) return true;
    const muted = Array.isArray(g.muted) ? (g.muted as string[]) : [];
    if (muted.includes(name)) return true;
    return false;
  }

  /** Replace `oldName` with `newName` in every membership field of a parsed chat. */
  private rewriteChatRefs(chat: Record<string, unknown>, oldName: string, newName: string): void {
    if (Array.isArray(chat.participants)) {
      chat.participants = (chat.participants as string[]).map((n) => (n === oldName ? newName : n));
    }
    if (chat.characterId === oldName) chat.characterId = newName;
    const g = (chat.group ?? {}) as Record<string, unknown>;
    if (Array.isArray(g.order)) {
      g.order = (g.order as string[]).map((n) => (n === oldName ? newName : n));
    }
    if (Array.isArray(g.muted)) {
      g.muted = (g.muted as string[]).map((n) => (n === oldName ? newName : n));
    }
    chat.group = g;
  }
}

/**
 * The sampling-preset store: `presets.json` in the storage root (migrated out
 * of agents.json during the ST-style rework). Same shape as the old
 * AgentPool.presets array.
 */
export class PresetStore {
  /** Load presets (empty list when missing/corrupt). */
  load(): SamplingPreset[] {
    const p = Storage.presetsPath;
    try {
      if (!fs.existsSync(p)) return [];
      const raw = fs.readFileSync(p, 'utf8');
      const json = JSON.parse(raw);
      const arr = Array.isArray(json) ? json : (json as { presets?: unknown }).presets;
      if (!Array.isArray(arr)) return [];
      return arr.filter((x): x is SamplingPreset => x && typeof x.name === 'string');
    } catch (e) {
      console.warn(`[characters] failed to load ${p}:`, (e as Error).message);
      return [];
    }
  }

  /** Save presets (atomic write: temp file + rename). */
  save(presets: SamplingPreset[]): void {
    const p = Storage.presetsPath;
    try {
      fs.mkdirSync(Storage.root, { recursive: true });
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ presets }, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, p);
    } catch (e) {
      console.warn(`[characters] failed to save ${p}:`, (e as Error).message);
    }
  }

  /** Insert or update a preset by name. Returns the updated list. */
  upsert(preset: SamplingPreset): SamplingPreset[] {
    const name = (preset?.name ?? '').trim();
    if (!name) return this.load();
    const list = this.load();
    const idx = list.findIndex((p) => p.name === name);
    if (idx >= 0) list[idx] = { ...preset, name };
    else list.push({ ...preset, name });
    this.save(list);
    return list;
  }

  /** Remove a preset by name. Returns the updated list. */
  remove(name: string): SamplingPreset[] {
    const list = this.load().filter((p) => p.name !== name);
    this.save(list);
    return list;
  }

  /** Find a preset by name (undefined when absent). */
  get(name: string): SamplingPreset | undefined {
    return this.load().find((p) => p.name === name);
  }
}
