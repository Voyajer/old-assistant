// Phase 6: agent access to skills.
//
// Five tools, registered in createAgent() (index.ts):
//  - `list_skills` (ungated): lists the available skills (name + description)
//    so the model knows what it can load. Read-only, so it does not prompt.
//  - `load_skill` (ungated): returns a skill's full instructions body so the
//    model can follow it. Read-only, so it does not prompt.
//  - `create_skill` (gated): writes a new skill file.
//  - `modify_skill` (gated): updates an existing skill's instructions.
//  - `delete_skill` (gated): deletes a skill file.
//
// The three write tools are SELF-gated (mirroring `read_chat` in tools/chats.ts):
// execute() builds a PermissionRequest of kind 'skill-write' (informative
// summary/detail, rememberKey = the skill name) and suspends on the
// PermissionGate until the user allows/denies. 'Always' is remembered per skill
// name (persisted in permissions.json) and resolves with no prompt on later
// writes to that skill.
//
// All five tools carry registry `approval: 'none'`: the agent loop's generic
// gating (kind 'tool', summary "Run tool …") is bypassed so the write tools can
// present the richer skill-write prompt. Self-gating also covers the MCP-host
// path, which would otherwise prompt with the generic kind.

import { GateDecisionResult, PermissionRequest, Tool } from '../../shared/types';
import { SkillStore } from '../skills';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';

/** D9 (item 27): the LLM's optional per-call approval wait (undefined = global default). */
function requestedWait(input: Record<string, unknown>): number | undefined {
  const v = input?.approval_wait_seconds;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface SkillToolsDeps {
  /** The skill store (data source for list/load/save/delete). */
  store: SkillStore;
  /** The calling agent's id (labels the permission prompt; 'main' today). */
  agentId: string;
  /**
   * Suspend until the user decides on a skill-write request (wired to the
   * PermissionGate in index.ts). Returns the decision; 'always' is persisted
   * by the gate for the request's rememberKey.
   */
  requestSkillWrite: (req: PermissionRequest) => Promise<GateDecisionResult>;
}

/**
 * A short, model-friendly note appended to a loaded skill so the model treats
 * it as instructions to follow (not just data to read).
 */
const LOAD_NOTE =
  'Follow the skill instructions above to complete the task. If a step needs a tool, use it.';

/** Build the five skill tools. */
export function createSkillTools(deps: SkillToolsDeps): {
  listSkillsTool: Tool;
  loadSkillTool: Tool;
  createSkillTool: Tool;
  modifySkillTool: Tool;
  deleteSkillTool: Tool;
} {
  const { store, agentId } = deps;

  const listSkillsTool: Tool = {
    name: 'list_skills',
    description:
      'Lists the available skills (name + one-line description). Use this to find a skill, then load_skill(name) to read its full instructions before following them.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      const skills = store.listSkills();
      if (skills.length === 0) {
        return {
          content:
            'There are no skills yet. You can create one with create_skill(name, description, instructions).',
        };
      }
      const lines = skills.map((s) => `- ${s.name}: ${s.description || '(no description)'}`);
      return {
        content:
          `Available skills (${skills.length}):\n` +
          lines.join('\n') +
          '\n\nUse load_skill(name) to read a skill\'s full instructions before following it.',
      };
    },
  };

  const loadSkillTool: Tool = {
    name: 'load_skill',
    description:
      'Loads a skill by name (see list_skills) and returns its full instructions. Read the instructions, then follow them to complete the task.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name to load (see list_skills).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { name?: string }): Promise<{ content: string; isError?: boolean }> {
      const name = input?.name;
      if (!name || typeof name !== 'string') {
        return { content: 'Missing required argument: name (the skill name to load).', isError: true };
      }
      const skill = store.getSkill(name);
      if (!skill) {
        return {
          content: `No skill found named "${name}". Use list_skills to see the available skills.`,
          isError: true,
        };
      }
      if (!skill.body) {
        return { content: `Skill "${name}" has no instructions body.`, isError: true };
      }
      return {
        content: `Skill "${name}"${skill.description ? ` — ${skill.description}` : ''}:\n\n${skill.body}\n\n${LOAD_NOTE}`,
      };
    },
  };

  const createSkillTool: Tool = {
    name: 'create_skill',
    description:
      'Creates a new skill (a reusable set of instructions the agent can load later). Requires the user\'s permission (allow / deny / always). Use this when the user asks you to remember a procedure or when a task reveals a repeatable workflow worth saving.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'The skill name: short, lowercase, hyphen-separated (e.g. "git-commit"). Becomes the file name.',
        },
        description: {
          type: 'string',
          description: 'A one-line summary of what the skill does (shown in list_skills).',
        },
        instructions: {
          type: 'string',
          description:
            'The full instructions body (markdown). Step-by-step, concrete, and self-contained so the agent can follow it without extra context.',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name', 'description', 'instructions'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'skill-write' (see file header).
    approval: 'none',
    async execute(input: {
      name?: string;
      description?: string;
      instructions?: string;
      approval_wait_seconds?: number;
    }): Promise<{ content: string; isError?: boolean }> {
      const name = input?.name;
      const description = input?.description;
      const instructions = input?.instructions;
      if (!name || typeof name !== 'string') {
        return { content: 'Missing required argument: name.', isError: true };
      }
      if (!description || typeof description !== 'string') {
        return { content: 'Missing required argument: description.', isError: true };
      }
      if (!instructions || typeof instructions !== 'string') {
        return { content: 'Missing required argument: instructions.', isError: true };
      }
      // Gate: ask the user for permission to create this skill. A remembered
      // 'always' (per skill name) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `skill-write-${name}-${Date.now().toString(36)}`,
        kind: 'skill-write',
        toolName: 'create_skill', // Item 19: per-agent auto-approve matching
        summary: `Create skill "${name}"`,
        detail: instructions,
        agentId,
        rememberKey: name,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
      };
      const decision = await deps.requestSkillWrite(req);
      if (decision === 'deny') {
        return {
          content: `The user denied creating skill "${name}". Do not try to create it again.`,
          isError: true,
        };
      }
      const skill = store.saveSkill(name, description, instructions);
      if (!skill) {
        return { content: `Failed to write skill "${name}".`, isError: true };
      }
      return {
        content: `Created skill "${name}". It now appears in list_skills and can be loaded with load_skill("${name}").`,
      };
    },
  };

  const modifySkillTool: Tool = {
    name: 'modify_skill',
    description:
      'Updates the instructions of an existing skill (see list_skills). The skill\'s name and description are preserved; only the instructions body is replaced. Requires the user\'s permission (allow / deny / always).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The existing skill name to modify (see list_skills).' },
        instructions: {
          type: 'string',
          description:
            'The new full instructions body (markdown), replacing the current one.',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name', 'instructions'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'skill-write' (see file header).
    approval: 'none',
    async execute(input: { name?: string; instructions?: string; approval_wait_seconds?: number }): Promise<{
      content: string;
      isError?: boolean;
    }> {
      const name = input?.name;
      const instructions = input?.instructions;
      if (!name || typeof name !== 'string') {
        return { content: 'Missing required argument: name.', isError: true };
      }
      if (!instructions || typeof instructions !== 'string') {
        return { content: 'Missing required argument: instructions.', isError: true };
      }
      const existing = store.getSkill(name);
      if (!existing) {
        return {
          content: `No skill found named "${name}". Use list_skills to see the available skills, or create_skill to make a new one.`,
          isError: true,
        };
      }
      // Gate: ask the user for permission to modify this skill. A remembered
      // 'always' (per skill name) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `skill-write-${name}-${Date.now().toString(36)}`,
        kind: 'skill-write',
        toolName: 'modify_skill', // Item 19: per-agent auto-approve matching
        summary: `Modify skill "${name}"`,
        detail: instructions,
        agentId,
        rememberKey: name,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
      };
      const decision = await deps.requestSkillWrite(req);
      if (decision === 'deny') {
        return {
          content: `The user denied modifying skill "${name}". Do not try to modify it again.`,
          isError: true,
        };
      }
      // Preserve the existing description; replace only the instructions body.
      const skill = store.saveSkill(name, existing.description, instructions);
      if (!skill) {
        return { content: `Failed to update skill "${name}".`, isError: true };
      }
      return {
        content: `Updated skill "${name}". Its instructions were replaced; the description is unchanged.`,
      };
    },
  };

  const deleteSkillTool: Tool = {
    name: 'delete_skill',
    description:
      'Deletes a skill by name (see list_skills). Requires the user\'s permission (allow / deny / always). Use this only when the user asks to remove a skill.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The skill name to delete (see list_skills).' },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'skill-write' (see file header).
    approval: 'none',
    async execute(input: { name?: string; approval_wait_seconds?: number }): Promise<{ content: string; isError?: boolean }> {
      const name = input?.name;
      if (!name || typeof name !== 'string') {
        return { content: 'Missing required argument: name.', isError: true };
      }
      const existing = store.getSkill(name);
      if (!existing) {
        return {
          content: `No skill found named "${name}". Use list_skills to see the available skills.`,
          isError: true,
        };
      }
      // Gate: ask the user for permission to delete this skill. A remembered
      // 'always' (per skill name) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `skill-write-${name}-${Date.now().toString(36)}`,
        kind: 'skill-write',
        toolName: 'delete_skill', // Item 19: per-agent auto-approve matching
        summary: `Delete skill "${name}"`,
        detail: existing.description ? `Description: ${existing.description}` : undefined,
        agentId,
        rememberKey: name,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
      };
      const decision = await deps.requestSkillWrite(req);
      if (decision === 'deny') {
        return {
          content: `The user denied deleting skill "${name}". Do not try to delete it again.`,
          isError: true,
        };
      }
      const ok = store.deleteSkill(name);
      if (!ok) {
        return { content: `Failed to delete skill "${name}".`, isError: true };
      }
      return { content: `Deleted skill "${name}". It no longer appears in list_skills.` };
    },
  };

  return { listSkillsTool, loadSkillTool, createSkillTool, modifySkillTool, deleteSkillTool };
}
