// Command-rule store for the terminal approval rework.
//
// Rules (command-rules.json) are whole-token entries:
//   { tool, type: "always" | "never", tokens: [...], reason?, created }
//
// Legacy entries (the old exact-string allowlist: { "<tool>:<cmd>": "allow" |
// "deny" }) are MIGRATED on first load: terminal entries become rules whose
// tokens are the FULL tokenized command — keeps them exactly as strict as
// before (the old behavior matched the exact command string; a full-token rule
// is at least that strict). Non-terminal entries (mouse rememberKeys, …) are
// moved verbatim into the gate's own memory file (gate-memory.json) so nothing
// is lost. A marker file records that the migration ran so it never repeats.
//
// A default NEVER list ("rm -r /", "rm -r ~", "dd", "mkfs", "chmod -R") is
// seeded on first run, marked isDefault (editable + deletable like any rule).

import * as fs from 'fs';
import * as path from 'path';
import { Storage } from './storage';
import { tokenize, CommandRule } from './command-parser';

/** Marker recording that the legacy permissions.json migration ran. */
const MIGRATION_MARKER = 'command-rules.migrated';

/** The default NEVER rules seeded on first run (spec section 5). */
const DEFAULT_NEVER_RULES: string[][] = [
  ['rm', '-r', '/'],
  ['rm', '-r', '~'],
  ['dd'],
  ['mkfs'],
  ['chmod', '-R'],
];

/**
 * The persisted command-rule store. Rules are whole-token ALWAYS/NEVER entries
 * in `<userData>/command-rules.json`; the legacy `permissions.json` exact-string
 * allowlist is migrated once (each old entry → a full-tokenized-command rule).
 */
export class CommandRuleStore {
  private rules: CommandRule[] = [];
  private loaded = false;

  private get file(): string {
    return Storage.commandRulesPath;
  }

  private get markerFile(): string {
    return path.join(Storage.root, MIGRATION_MARKER);
  }

  /** Load (once) the rules + run the legacy migration / default seeding. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      fs.mkdirSync(Storage.root, { recursive: true });
      this.migrateLegacyPermissions();
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        const data = JSON.parse(raw) as CommandRule[];
        if (Array.isArray(data)) {
          this.rules = data.filter(
            (r) =>
              r &&
              typeof r.tool === 'string' &&
              (r.type === 'always' || r.type === 'never') &&
              Array.isArray(r.tokens)
          );
        }
      }
      this.seedDefaults();
    } catch (e) {
      console.warn('[command-rules] could not load rules:', (e as Error).message);
    }
  }

  /**
   * One-time migration of the legacy permissions.json allowlist
   * ({ "<tool>:<cmd>": "allow" | "deny" } exact-string entries): terminal
   * entries become rules whose tokens are the FULL tokenized command (as strict
   * as before). 'allow' → 'always'; 'deny' → 'never'. Non-terminal entries
   * (mouse rememberKeys, …) are moved verbatim into the gate's own memory file
   * (gate-memory.json) so nothing is lost. The old file is renamed to
   * permissions.json.migrated.bak and a marker records the migration.
   */
  private migrateLegacyPermissions(): void {
    const legacyPath = Storage.permissionsPath;
    if (fs.existsSync(this.markerFile) || !fs.existsSync(legacyPath)) return;
    try {
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const data = JSON.parse(raw) as Record<string, 'allow' | 'deny'>;
      const migrated: CommandRule[] = [];
      const memory: Record<string, 'allow' | 'deny'> = {};
      for (const [key, decision] of Object.entries(data)) {
        if (decision !== 'allow' && decision !== 'deny') continue;
        // Key format: "<toolName>:<argKey>" (see toolRememberKey in permissions.ts).
        const sep = key.indexOf(':');
        const tool = sep > 0 ? key.slice(0, sep) : '';
        const argKey = sep > 0 ? key.slice(sep + 1) : '';
        if (tool === 'terminal' && argKey) {
          const tokens = tokenize(argKey);
          if (tokens.length === 0) continue;
          migrated.push({
            tool,
            type: decision === 'allow' ? 'always' : 'never',
            tokens,
            created: Date.now(),
          });
          continue;
        }
        // Everything else (mouse rememberKeys, non-command keys) keeps the
        // legacy gate behavior — moved verbatim into the gate's memory file.
        memory[key] = decision;
      }
      if (migrated.length > 0) {
        this.rules.push(...migrated);
        this.save();
      }
      if (Object.keys(memory).length > 0) {
        const memPath = Storage.permissionMemoryPath;
        let existing: Record<string, 'allow' | 'deny'> = {};
        try {
          if (fs.existsSync(memPath)) existing = JSON.parse(fs.readFileSync(memPath, 'utf8'));
        } catch { /* corrupt — overwrite */ }
        fs.writeFileSync(memPath, JSON.stringify({ ...existing, ...memory }, null, 2) + '\n', 'utf8');
      }
      fs.renameSync(legacyPath, `${legacyPath}.migrated.bak`);
      fs.writeFileSync(this.markerFile, new Date().toISOString() + '\n', 'utf8');
      console.log(
        `[command-rules] migrated ${migrated.length} legacy permission(s) → token rules, ` +
          `${Object.keys(memory).length} gate rememberKey(s) → gate-memory.json`
      );
    } catch (e) {
      console.warn('[command-rules] legacy migration failed:', (e as Error).message);
    }
  }

  /** Seed the default NEVER rules on first run (marked isDefault). */
  private seedDefaults(): void {
    let changed = false;
    for (const tokens of DEFAULT_NEVER_RULES) {
      const exists = this.rules.some(
        (r) => r.tool === 'terminal' && r.type === 'never' && sameTokens(r.tokens, tokens)
      );
      if (!exists) {
        this.rules.push({
          tool: 'terminal',
          type: 'never',
          tokens,
          created: Date.now(),
          isDefault: true,
        });
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** All rules (copy). */
  list(): CommandRule[] {
    this.ensureLoaded();
    return this.rules.map((r) => ({ ...r, tokens: [...r.tokens] }));
  }

  /** The rules for a tool + type (terminal rules by default). */
  listFor(tool: string, type: 'always' | 'never'): CommandRule[] {
    return this.list().filter((r) => r.tool === tool && r.type === type);
  }

  /**
   * Add a rule (idempotent: an identical tool+type+tokens entry is not
   * duplicated). Returns the stored rule.
   */
  add(rule: Omit<CommandRule, 'created'> & { created?: number }): CommandRule {
    this.ensureLoaded();
    const existing = this.rules.find(
      (r) => r.tool === rule.tool && r.type === rule.type && sameTokens(r.tokens, rule.tokens)
    );
    if (existing) {
      // Update the optional fields (reason) on the existing rule.
      if (rule.reason !== undefined) existing.reason = rule.reason;
      this.save();
      return { ...existing, tokens: [...existing.tokens] };
    }
    const stored: CommandRule = {
      tool: rule.tool,
      type: rule.type,
      tokens: [...rule.tokens],
      ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
      created: rule.created ?? Date.now(),
      ...(rule.isDefault !== undefined ? { isDefault: rule.isDefault } : {}),
    };
    this.rules.push(stored);
    this.save();
    return { ...stored, tokens: [...stored.tokens] };
  }

  /**
   * Remove a rule by identity (tool + type + tokens). Returns true when a rule
   * was removed.
   */
  remove(tool: string, type: 'always' | 'never', tokens: string[]): boolean {
    this.ensureLoaded();
    const idx = this.rules.findIndex((r) => r.tool === tool && r.type === type && sameTokens(r.tokens, tokens));
    if (idx === -1) return false;
    this.rules.splice(idx, 1);
    this.save();
    return true;
  }

  /** Persist the rules (atomic tmp+rename). */
  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.rules, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn('[command-rules] could not save rules:', (e as Error).message);
    }
  }
}

/** True when two token lists are identical (exact, case-sensitive). */
function sameTokens(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}