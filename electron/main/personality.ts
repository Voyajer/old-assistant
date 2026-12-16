import * as fs from 'fs';
import * as path from 'path';
import { CharacterAsset, CharacterCard, PersonaSummary } from '../shared/types';
import { loadConfig } from './config';
import { Storage } from './storage';

// Re-exported for existing importers (the interfaces moved to shared/types.ts
// during the ST-style rework so the renderer can reference them too).
export type { CharacterAsset, CharacterCard };

/**
 * M8: character card V2 (chara_card_v2) personality.
 *
 * A character card is the JSON format used by SillyTavern and the broader
 * character-card ecosystem:
 *
 *   { "spec": "chara_card_v2", "spec_version": "2.0", "data": { ... } }
 *
 * The loader is deliberately lenient: any field may be absent, and a
 * non-`chara_card_v2` spec is accepted with a warning. A missing or invalid
 * file yields `null` (with a console warning) — it never throws, so a bad
 * card can never crash the app.
 */

/** Hard cap on the rendered persona block (protects the context window). */
const MAX_BLOCK_CHARS = 4000;
/** Per-field caps so one huge field cannot eat the whole budget. */
const FIELD_CAPS: Record<string, number> = {
  description: 2000,
  personality: 1500,
  scenario: 1000,
  mesExample: 1500,
  systemPrompt: 1500,
  postHistoryInstructions: 1000,
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Extract a non-empty trimmed string field, or undefined. */
function str(data: Record<string, unknown>, key: string): string | undefined {
  const v = data[key];
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function cap(text: string, field: string): string {
  const limit = FIELD_CAPS[field] ?? 1000;
  return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

/**
 * Read + parse a chara_card_v2 file. Returns a normalized card, or null if
 * the file is missing/invalid (with a console warning — never throws).
 */
export function loadCharacterCard(filePath: string): CharacterCard | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e: any) {
    console.warn(`[personality] cannot read character card at ${filePath}: ${e?.message ?? e}`);
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e: any) {
    console.warn(`[personality] character card at ${filePath} is not valid JSON: ${e?.message ?? e}`);
    return null;
  }
  if (!isPlainObject(json) || !isPlainObject(json.data)) {
    console.warn(
      `[personality] character card at ${filePath} is not a chara card (missing "data" object); ignoring it`
    );
    return null;
  }
  const data = json.data;
  const spec = str(json, 'spec');
  if (spec && spec !== 'chara_card_v2') {
    console.warn(
      `[personality] character card spec is "${spec}" (expected "chara_card_v2"); accepting it anyway`
    );
  }
  const card: CharacterCard = {
    name: str(data, 'name'),
    description: str(data, 'description'),
    personality: str(data, 'personality'),
    scenario: str(data, 'scenario'),
    firstMessage: str(data, 'first_mes'),
    mesExample: str(data, 'mes_example'),
    creatorNotes: str(data, 'creator_notes'),
    systemPrompt: str(data, 'system_prompt'),
    postHistoryInstructions: str(data, 'post_history_instructions'),
    spec,
    specVersion: str(json, 'spec_version'),
  };
  // ST fields: tags (data.tags: string[]), creator, character_version.
  const rawTags = data.tags;
  if (Array.isArray(rawTags)) {
    const tags = rawTags.filter((t): t is string => typeof t === 'string');
    if (tags.length > 0) card.tags = tags;
  }
  card.creator = str(data, 'creator');
  card.characterVersion = str(data, 'character_version');
  // ST extensions (data.extensions: object). The app's per-character runtime
  // settings live at data.extensions.assistant (see AssistantExt in shared/types).
  if (isPlainObject(data.extensions)) {
    card.extensions = data.extensions as Record<string, unknown>;
  }
  // optional asset references (data.assets: { name, src }[]).
  const rawAssets = data.assets;
  if (Array.isArray(rawAssets)) {
    const assets: CharacterAsset[] = [];
    for (const a of rawAssets) {
      if (isPlainObject(a) && typeof a.name === 'string' && typeof a.src === 'string') {
        assets.push({ name: a.name, src: a.src });
      }
    }
    if (assets.length > 0) card.assets = assets;
  }
  // optional avatar (data URL or local path).
  const avatar = str(data, 'avatar');
  if (avatar) card.avatar = avatar;
  return card;
}

/**
 * Render a compact, LLM-friendly persona block from the card. Only fields
 * that are present are included; the whole block is capped at
 * MAX_BLOCK_CHARS. Returns '' if the card has no usable fields.
 */
export function renderPersonalityBlock(card: CharacterCard): string {
  const hasPersona =
    card.name || card.description || card.personality || card.scenario || card.mesExample;
  if (!hasPersona && !card.systemPrompt && !card.postHistoryInstructions) return '';

  const lines: string[] = ['PERSONA'];
  if (card.name) lines.push(`Name: ${card.name}`);
  if (card.description) lines.push(cap(card.description, 'description'));
  if (card.personality) lines.push(`Personality: ${cap(card.personality, 'personality')}`);
  if (card.scenario) lines.push(`Scenario: ${cap(card.scenario, 'scenario')}`);
  if (card.mesExample) {
    lines.push('Example dialogue (match this tone):');
    lines.push(cap(card.mesExample, 'mesExample'));
  }
  let block = lines.join('\n');
  if (card.systemPrompt) {
    block += `\n\nCARD INSTRUCTIONS (additional instructions from the character card — follow them alongside the base instructions, which always take precedence for safety and tool use):\n${cap(
      card.systemPrompt,
      'systemPrompt'
    )}`;
  }
  if (card.postHistoryInstructions) {
    block += `\n\nPOST-HISTORY INSTRUCTIONS (from the character card — keep applying these to the ongoing conversation):\n${cap(
      card.postHistoryInstructions,
      'postHistoryInstructions'
    )}`;
  }
  if (block.length > MAX_BLOCK_CHARS) {
    block = `${block.slice(0, MAX_BLOCK_CHARS)}…[truncated]`;
  }
  return block;
}

/** The card's name + first message for the renderer (null if nothing to show). */
export function getPersonaSummary(card: CharacterCard | null): PersonaSummary | null {
  if (!card) return null;
  const summary: PersonaSummary = {};
  if (card.name) summary.name = card.name;
  if (card.firstMessage) summary.firstMessage = card.firstMessage;
  return summary.name || summary.firstMessage ? summary : null;
}

/**
 * Save a character card to disk in chara_card_v2 format. Preserves the
 * existing spec/spec_version if present in the card; defaults to
 * chara_card_v2 / 2.0 otherwise. Creates parent directories as needed.
 * Returns true on success, false on failure (with a console warning).
 */
export function saveCharacterCard(filePath: string, card: CharacterCard): boolean {
  try {
    const data: Record<string, unknown> = {};
    if (card.name) data.name = card.name;
    if (card.description) data.description = card.description;
    if (card.personality) data.personality = card.personality;
    if (card.scenario) data.scenario = card.scenario;
    if (card.firstMessage) data.first_mes = card.firstMessage;
    if (card.mesExample) data.mes_example = card.mesExample;
    if (card.creatorNotes) data.creator_notes = card.creatorNotes;
    if (card.systemPrompt) data.system_prompt = card.systemPrompt;
    if (card.postHistoryInstructions) data.post_history_instructions = card.postHistoryInstructions;
    // ST fields round-trip: tags, creator, character_version, extensions.
    if (card.tags && card.tags.length > 0) data.tags = card.tags;
    if (card.creator) data.creator = card.creator;
    if (card.characterVersion) data.character_version = card.characterVersion;
    if (card.extensions) data.extensions = card.extensions;
    // persist asset references + avatar so they survive a save.
    if (card.assets && card.assets.length > 0) data.assets = card.assets;
    if (card.avatar) data.avatar = card.avatar;

    const out = {
      spec: card.spec || 'chara_card_v2',
      spec_version: card.specVersion || '2.0',
      data,
    };

    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(out, null, 2) + '\n', 'utf8');
    return true;
  } catch (e: any) {
    console.warn(`[personality] failed to save character card at ${filePath}: ${e?.message ?? e}`);
    return false;
  }
}

// --- default card + safe asset storage --------------------------------

/** The default card's location in app storage. */
export function defaultCardPath(): string {
  return Storage.characterPath('default');
}

/**
 * seed the default character card into app storage
 * (`Storage.charactersDir/default.json`) from the bundled
 * `characters/default.json` (project root). Idempotent — does nothing when the
 * stored card already exists. Returns the stored path, or null when no bundled
 * seed could be found (the app then runs with the neutral personality).
 */
export function seedDefaultCard(): string | null {
  const target = defaultCardPath();
  if (fs.existsSync(target)) return target;
  // ST-style rework (spec E): once the agent-pool migration has run, the main
  // character lives at characters/<name>.json — never re-seed default.json
  // (it would appear as a duplicate "default" entry in the character store).
  try {
    if (loadConfig().migrations?.agentsToCharacters) return null;
  } catch {
    /* config unreadable — fall through and seed */
  }
  // Candidate seed locations: the project root (cwd) and the compiled
  // location (dist/main → project root).
  const candidates = [
    path.join(process.cwd(), 'characters', 'default.json'),
    path.join(__dirname, '..', '..', 'characters', 'default.json'),
  ];
  for (const src of candidates) {
    try {
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(Storage.charactersDir, { recursive: true });
      fs.copyFileSync(src, target);
      console.log(`[personality] seeded default character card at ${target}`);
      return target;
    } catch (e: any) {
      console.warn(`[personality] could not seed default card from ${src}: ${e?.message ?? e}`);
    }
  }
  return null;
}

/**
 * resolve the card path to use. When `configuredPath` is set and
 * exists, it wins; otherwise the seeded default card is used (when present).
 * Returns null when no usable card exists.
 */
export function resolveCardPathWithDefault(configuredPath: string | null): string | null {
  if (configuredPath) {
    try {
      if (fs.existsSync(configuredPath)) return configuredPath;
    } catch {
      /* fall through to the default */
    }
  }
  return seedDefaultCard();
}

/**
 * copy a card's referenced assets into the card's safe storage dir
 * (`Storage.characterAssetsDir(cardName)`) so they survive the source being
 * deleted. Handles:
 *  - `card.assets[]`: each `src` that is an existing local file is copied to
 *    `assets/<name>` (the source extension is appended when `name` has none);
 *    a data-URL `src` is decoded and written to `assets/<name>`.
 *  - `card.avatar`: a data URL is written to `assets/avatar-assistant.<ext>`;
 *    a local file path is copied there.
 * The card is MUTATED: references are rewritten to the copied (durable)
 * paths. Returns the list of copied destination paths (for logging).
 */
export function copyCharacterAssets(cardName: string, card: CharacterCard): string[] {
  const copied: string[] = [];
  const assetsDir = Storage.characterAssetsDir(cardName);
  try {
    fs.mkdirSync(assetsDir, { recursive: true });
  } catch (e: any) {
    console.warn(`[personality] could not create assets dir ${assetsDir}: ${e?.message ?? e}`);
    return copied;
  }

  /** Write a data URL to `destPath`; returns true on success. */
  const writeDataUrl = (dataUrl: string, destPath: string): boolean => {
    try {
      const comma = dataUrl.indexOf(',');
      if (!dataUrl.startsWith('data:') || comma === -1) return false;
      const b64 = dataUrl.slice(comma + 1);
      fs.writeFileSync(destPath, Buffer.from(b64, 'base64'));
      return true;
    } catch (e: any) {
      console.warn(`[personality] could not write data URL to ${destPath}: ${e?.message ?? e}`);
      return false;
    }
  };

  /** Extension (with dot) from a data URL's mime, or '' when unknown. */
  const extFromDataUrl = (dataUrl: string): string => {
    const mime = dataUrl.slice(5, dataUrl.indexOf(';') > 0 ? dataUrl.indexOf(';') : dataUrl.length);
    switch (mime) {
      case 'image/png': return '.png';
      case 'image/jpeg': return '.jpg';
      case 'image/gif': return '.gif';
      case 'image/webp': return '.webp';
      case 'image/bmp': return '.bmp';
      case 'image/svg+xml': return '.svg';
      default: return '';
    }
  };

  // (a) card.assets[]
  if (card.assets) {
    for (const asset of card.assets) {
      const src = asset.src;
      const baseName = asset.name || path.basename(src);
      let destName = baseName;
      if (src.startsWith('data:')) {
        if (!path.extname(destName)) destName += extFromDataUrl(src) || '.bin';
      } else if (!path.extname(destName)) {
        destName += path.extname(src) || '';
      }
      const dest = path.join(assetsDir, destName);
      try {
        if (src.startsWith('data:')) {
          if (writeDataUrl(src, dest)) {
            asset.src = dest;
            copied.push(dest);
          }
        } else if (fs.existsSync(src)) {
          fs.copyFileSync(src, dest);
          asset.src = dest;
          copied.push(dest);
        }
        // Remote URLs (http/https) are left as-is (not downloaded).
      } catch (e: any) {
        console.warn(`[personality] could not copy asset "${asset.name}" from ${src}: ${e?.message ?? e}`);
      }
    }
  }

  // (b) card.avatar (data URL or local path) → assets/avatar-assistant.<ext>
  if (card.avatar) {
    const av = card.avatar;
    let destName = 'avatar-assistant';
    if (av.startsWith('data:')) {
      destName += extFromDataUrl(av) || '.png';
    } else {
      destName += path.extname(av) || '.png';
    }
    const dest = path.join(assetsDir, destName);
    try {
      if (av.startsWith('data:')) {
        if (writeDataUrl(av, dest)) {
          card.avatar = dest;
          copied.push(dest);
        }
      } else if (fs.existsSync(av)) {
        fs.copyFileSync(av, dest);
        card.avatar = dest;
        copied.push(dest);
      }
    } catch (e: any) {
      console.warn(`[personality] could not copy avatar from ${av}: ${e?.message ?? e}`);
    }
  }

  return copied;
}
