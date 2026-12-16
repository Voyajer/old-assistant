// Phase 6: skill store.
//
// Skills are markdown instruction files in `Storage.skillsDir` (one file per
// skill: `<name>.md`). A skill is NOT executable code — it is a named,
// reusable procedure the agent can load into its context and follow. Format:
//
//   ---
//   name: git-commit
//   description: Stage and commit changes with a conventional-commit message.
//   ---
//   # Git commit
//   1. Run `git status` …
//   2. …
//
// The front-matter (`name` + `description`) is what `listSkills()` and the
// system prompt show; the body (everything after the front-matter) is what
// `getSkill()` returns for the model to follow.
//
// This is a generic registry: the subagent design's `TierRegistry` can filter
// which skills a tier sees (e.g. tier ≥ 2 can `load` but not `create`). The
// store itself is tier-agnostic — it just reads/writes files.

import * as fs from 'fs';
import { Storage } from './storage';

/** A skill's parsed metadata + body. */
export interface Skill {
  /** The skill name (the file name without `.md`; also the front-matter name). */
  name: string;
  /** One-line description (front-matter `description`; '' when absent). */
  description: string;
  /** The full instructions body (markdown, after the front-matter). */
  body: string;
  /** The file path on disk. */
  path: string;
}

/** A skill's name + description (for `listSkills()` / the system prompt). */
export interface SkillSummary {
  name: string;
  description: string;
}

/**
 * Parse a leading YAML-ish front-matter block. Returns `{ name, description,
 * body }`. `body` is the content after the closing `---` (trimmed). When there
 * is no front-matter (or it is malformed / unterminated), `body` is the whole
 * file and `name`/`description` are '' — so hand-edited or model-authored
 * files stay loadable even if the front-matter is imperfect.
 */
function parseFrontMatter(raw: string): { name: string; description: string; body: string } {
  const lines = raw.split(/\r?\n/);
  // The front-matter must start on the first line with `---`.
  if (lines[0]?.trim() !== '---') {
    return { name: '', description: '', body: raw.trim() };
  }
  // Find the closing `---`.
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      close = i;
      break;
    }
  }
  if (close === -1) {
    // No closing delimiter — treat the whole file as the body.
    return { name: '', description: '', body: raw.trim() };
  }
  let name = '';
  let description = '';
  for (let i = 1; i < close; i++) {
    const m = lines[i].match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let value = m[2].trim();
    // Strip one pair of surrounding quotes, if present.
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key === 'name') name = value;
    else if (key === 'description') description = value;
  }
  const body = lines.slice(close + 1).join('\n').trim();
  return { name, description, body };
}

/**
 * Parse a skill file's content into a `Skill`. The `name` argument is the file
 * name (without `.md`) and is used as a fallback when the front-matter has no
 * `name:` line.
 */
export function parseSkillFile(name: string, raw: string): Skill {
  const fm = parseFrontMatter(raw);
  return {
    name: fm.name || name,
    description: fm.description || '',
    body: fm.body,
    path: Storage.skillPath(name),
  };
}

/**
 * Serialize a skill to its canonical file content (front-matter + body). Used
 * by `saveSkill` so the on-disk format is always well-formed. The description
 * is flattened to a single line (it is a one-line summary).
 */
export function renderSkillFile(name: string, description: string, body: string): string {
  const desc = description.replace(/\r?\n/g, ' ').trim();
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body.trim()}\n`;
}

/**
 * The skill store: file-per-skill under `Storage.skillsDir`. All methods are
 * synchronous (the files are small and the operations quick) and never throw —
 * a missing/corrupt file degrades to an empty result or `null` so a bad skill
 * can never crash the agent loop.
 */
export class SkillStore {
  /** List all skills (name + description), sorted by name. */
  listSkills(): SkillSummary[] {
    const out: SkillSummary[] = [];
    for (const name of this.skillNames()) {
      const skill = this.getSkill(name);
      if (skill) out.push({ name: skill.name, description: skill.description });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  /** Load a skill by name (null when it does not exist or cannot be read). */
  getSkill(name: string): Skill | null {
    const p = Storage.skillPath(name);
    try {
      if (!fs.existsSync(p)) return null;
      const raw = fs.readFileSync(p, 'utf8');
      return parseSkillFile(name, raw);
    } catch (e) {
      console.warn(`[skills] could not read ${p}:`, (e as Error).message);
      return null;
    }
  }

  /**
   * Create or overwrite a skill. The file is always written in the canonical
   * front-matter format. Returns the written skill, or null on failure.
   */
  saveSkill(name: string, description: string, body: string): Skill | null {
    const p = Storage.skillPath(name);
    try {
      fs.mkdirSync(Storage.skillsDir, { recursive: true });
      fs.writeFileSync(p, renderSkillFile(name, description, body), 'utf8');
      return this.getSkill(name);
    } catch (e) {
      console.warn(`[skills] could not write ${p}:`, (e as Error).message);
      return null;
    }
  }

  /** Delete a skill by name. Returns true when a file was removed. */
  deleteSkill(name: string): boolean {
    const p = Storage.skillPath(name);
    try {
      if (!fs.existsSync(p)) return false;
      fs.unlinkSync(p);
      return true;
    } catch (e) {
      console.warn(`[skills] could not delete ${p}:`, (e as Error).message);
      return false;
    }
  }

  /** The skill names (file names without `.md`) in the skills dir. */
  private skillNames(): string[] {
    try {
      if (!fs.existsSync(Storage.skillsDir)) return [];
      return fs
        .readdirSync(Storage.skillsDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => f.slice(0, -3));
    } catch (e) {
      console.warn('[skills] could not list skills dir:', (e as Error).message);
      return [];
    }
  }
}
