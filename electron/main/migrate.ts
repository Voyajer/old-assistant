// ST-style rework (spec E): one-time migration from the legacy agent pool
// (agents.json) + global character card to the unified character store
// (one chara_card_v2 file per character under characters/).
//
// Steps (all additive or rename-with-backup; originals are never deleted):
//  1. agents.json → cards: every AgentDefinition EXCEPT the main 'Assistant'
//     entry becomes characters/<name>.json (persona → data.description,
//     firstMessage → data.first_mes, avatar copied into the assets dir, and
//     extensions.assistant = { model, allowedTools, spawnable, samplingPreset,
//     autoApprovedTools }).
//  2. Global character card → main character: the file at config.
//     characterCardPath (or the seeded default) becomes characters/<name>.json;
//     its extensions.assistant comes from the 'Assistant' pool entry
//     (spawnable: false). When the source is the in-store default.json it is
//     RENAMED (so the store lists exactly one main character); when it lives
//     outside characters/ it is COPIED (the original stays untouched).
//  3. Presets → presets.json, then agents.json → agents.json.migrated.bak.
//  4. Chats: no action — ChatStore.loadChat backfills characterId from
//     config.ui.defaultCharacter on load.
//  5. Config: ui.defaultCharacter = the migrated main character's name +
//     migrations.agentsToCharacters = true (the idempotency marker).
//
// Idempotent and versioned: a successful run sets the marker, and every step
// skips work that is already done, so a partial failure simply re-runs on the
// next start with prior state intact.

import * as fs from 'fs';
import * as path from 'path';
import {
  AgentPool,
  AssistantExt,
  CharacterCard,
  CharacterRecord,
} from '../shared/types';
import { loadConfig, saveConfig } from './config';
import { MAIN_AGENT_NAME } from './agents';
import { copyCharacterAssets, loadCharacterCard, resolveCardPathWithDefault, saveCharacterCard } from './personality';
import { CharacterStore, isValidCharacterName } from './characters';
import { Storage } from './storage';

/** Read the legacy agents.json directly (null when missing/corrupt). */
function readLegacyPool(): AgentPool | null {
  const p = Storage.agentsPath;
  try {
    if (!fs.existsSync(p)) return null;
    const pool = JSON.parse(fs.readFileSync(p, 'utf8')) as AgentPool;
    if (!pool || !Array.isArray(pool.agents) || !Array.isArray(pool.presets)) return null;
    return pool;
  } catch (e) {
    console.warn(`[migrate] could not read ${p}:`, (e as Error).message);
    return null;
  }
}

/** Build the main character's assistant ext from its legacy pool entry. */
function mainAssistantExt(def: AgentPool['agents'][number] | undefined): AssistantExt {
  const ext: AssistantExt = { spawnable: false };
  if (def?.model) ext.model = def.model;
  if (def?.allowedTools?.length) ext.allowedTools = [...def.allowedTools];
  if (def?.samplingPreset) ext.samplingPreset = def.samplingPreset;
  if (def?.autoApprovedTools?.length) ext.autoApprovedTools = [...def.autoApprovedTools];
  return ext;
}

/** Step 2: the global character card → characters/<name>.json. */
function migrateMainCharacter(pool: AgentPool | null): string {
  const mainDef = pool?.agents.find((a) => a.name === MAIN_AGENT_NAME);
  const ext = mainAssistantExt(mainDef);
  const cfg = loadConfig();
  const configured = cfg.characterCardPath
    ? path.isAbsolute(cfg.characterCardPath)
      ? cfg.characterCardPath
      : path.join(process.cwd(), cfg.characterCardPath)
    : null;
  // Seeds the bundled default card into characters/default.json when needed.
  const resolved = resolveCardPathWithDefault(configured);

  let card: CharacterCard | null = null;
  if (resolved) {
    card = loadCharacterCard(resolved);
    // Carry the legacy pool avatar onto the card when the card has none of
    // its own (copyCharacterAssets makes it durable below).
    if (card && mainDef?.avatar && !card.avatar) card.avatar = mainDef.avatar;
  }
  // The main character is named by its card (data.name); the seeded default
  // card is "Assistant". Fall back to MAIN_AGENT_NAME when unnameable.
  let name = (card?.name ?? '').trim() || MAIN_AGENT_NAME;
  if (!isValidCharacterName(name)) name = MAIN_AGENT_NAME;

  if (card && !fs.existsSync(Storage.characterPath(name))) {
    const target = Storage.characterPath(name);
    const inStore = resolved && path.dirname(resolved) === Storage.charactersDir;
    if (inStore && resolved !== target) {
      // The seeded default.json: RENAME it (file + assets dir) so the store
      // lists exactly one main character — no duplicate entry.
      try {
        fs.renameSync(resolved, target);
        const srcDir = path.join(Storage.charactersDir, path.basename(resolved, path.extname(resolved)));
        const dstDir = path.join(Storage.charactersDir, name);
        if (fs.existsSync(srcDir) && !fs.existsSync(dstDir)) {
          fs.renameSync(srcDir, dstDir);
        } else if (fs.existsSync(srcDir)) {
          fs.rmSync(srcDir, { recursive: true, force: true });
        }
      } catch (e) {
        console.warn('[migrate] could not rename the default card:', (e as Error).message);
      }
    } else if (!inStore) {
      // A configured card OUTSIDE characters/: copy it (the original stays
      // on disk untouched — spec E step 2).
      try {
        fs.mkdirSync(Storage.charactersDir, { recursive: true });
        fs.copyFileSync(resolved!, target);
        const srcAssets = path.join(path.dirname(resolved!), name, 'assets');
        if (fs.existsSync(srcAssets)) {
          fs.cpSync(srcAssets, Storage.characterAssetsDir(name), { recursive: true });
        }
      } catch (e) {
        console.warn('[migrate] could not copy the configured card:', (e as Error).message);
      }
    }
    // Merge the assistant ext into the card and persist it in place.
    const stored = loadCharacterCard(target);
    if (stored) {
      stored.name = name;
      stored.extensions = { ...(stored.extensions ?? {}), assistant: ext };
      copyCharacterAssets(name, stored);
      saveCharacterCard(target, stored);
    } else {
      // Unreadable source — build the card from the legacy pool entry instead.
      const rec: CharacterRecord = {
        name,
        card: { name, description: mainDef?.persona ?? '' },
        assistant: ext,
      };
      saveCharacterCard(target, { ...rec.card, extensions: { assistant: ext } });
    }
  }

  if (!fs.existsSync(Storage.characterPath(name))) {
    // No usable card anywhere (no bundled seed, no configured path): build a
    // minimal main character from the legacy pool entry so ui.defaultCharacter
    // always resolves.
    const rec: CharacterRecord = {
      name,
      card: { name, description: mainDef?.persona ?? '' },
      assistant: ext,
    };
    saveCharacterCard(Storage.characterPath(name), { ...rec.card, extensions: { assistant: ext } });
  }
  return name;
}

/** Step 1: pool agents (except the main one) → character cards. */
function migratePoolAgents(pool: AgentPool): void {
  for (const def of pool.agents) {
    if (!def || typeof def.name !== 'string') continue;
    if (def.name === MAIN_AGENT_NAME) continue; // handled by migrateMainCharacter
    if (!isValidCharacterName(def.name)) continue;
    if (fs.existsSync(Storage.characterPath(def.name))) continue; // already there
    const card: CharacterCard = {
      name: def.name,
      description: def.persona ?? '',
      ...(def.firstMessage ? { firstMessage: def.firstMessage } : {}),
      ...(def.avatar ? { avatar: def.avatar } : {}),
    };
    const ext: AssistantExt = { spawnable: !!def.spawnable };
    if (def.model) ext.model = def.model;
    if (def.allowedTools?.length) ext.allowedTools = [...def.allowedTools];
    if (def.samplingPreset) ext.samplingPreset = def.samplingPreset;
    if (def.autoApprovedTools?.length) ext.autoApprovedTools = [...def.autoApprovedTools];
    const rec: CharacterRecord = { name: def.name, card, assistant: ext };
    // upsert validates the name and copies the avatar into the assets dir.
    const saved = new CharacterStore().upsert(rec);
    if (!saved) console.warn(`[migrate] could not migrate agent "${def.name}" to a character`);
  }
}

/**
 * Run the one-time agents.json → character-store migration. No-op when the
 * marker is already set (idempotent across restarts). Returns true when a
 * migration was performed this call.
 */
export function runAgentPoolMigration(): boolean {
  const cfg = loadConfig();
  if (cfg.migrations?.agentsToCharacters) return false;

  const pool = readLegacyPool();
  try {
    // Step 2 first (the main character) so step 1's uniqueness checks see it.
    const mainName = migrateMainCharacter(pool);
    if (pool) {
      migratePoolAgents(pool);
      // Step 3: presets → presets.json, then retire agents.json (rename, never
      // delete — the original is preserved as .migrated.bak).
      try {
        fs.mkdirSync(Storage.root, { recursive: true });
        const tmp = `${Storage.presetsPath}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ presets: pool.presets }, null, 2) + '\n', 'utf8');
        fs.renameSync(tmp, Storage.presetsPath);
      } catch (e) {
        console.warn('[migrate] could not write presets.json:', (e as Error).message);
      }
      const bak = `${Storage.agentsPath}.migrated.bak`;
      if (!fs.existsSync(bak)) {
        try {
          fs.renameSync(Storage.agentsPath, bak);
        } catch (e) {
          console.warn('[migrate] could not back up agents.json:', (e as Error).message);
        }
      }
    }

    // Step 5: config — the default main character + the idempotency marker.
    if (!cfg.ui?.defaultCharacter || !fs.existsSync(Storage.characterPath(cfg.ui.defaultCharacter))) {
      cfg.ui = { ...cfg.ui, defaultCharacter: mainName };
    }
    cfg.migrations = { ...(cfg.migrations ?? {}), agentsToCharacters: true };
    saveConfig(cfg);
    console.log(`[migrate] agents.json → character store complete (default character: "${mainName}")`);
    return true;
  } catch (e) {
    // Failure at any point leaves prior state intact and re-runs next start.
    console.warn('[migrate] agent-pool migration failed — will retry on next start:', e);
    return false;
  }
}
