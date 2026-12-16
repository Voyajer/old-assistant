// ST rework (C.1): the 3 character_* tools for in-chat group management.
//
// All three operate on the CURRENT chat — they never spawn a new one:
//
//   character_add(name)        → add a stored character to this chat's
//     participants (+ extend group.order), system notice "👥 X joined the
//     chat", emit 'group-updated'. A 1-on-1 chat with a different character
//     converts into a group. GATED: kind 'join-chat', rememberKey
//     'char-join:<name>' (allow / deny / always).
//   character_remove(name)     → remove from participants/order (last member
//     cannot be removed), system notice "👋 X left the chat", emit
//     'group-updated'. GATED: kind 'leave-chat', rememberKey
//     'char-remove:<name>'.
//   character_set_main(name)   → set chat.characterId (swap participants[0]
//     when 1-on-1), rebuild the main agent for 1-on-1 chats, emit
//     'character-changed'. GATED: kind 'set-main', rememberKey
//     'char-main:<name>'.
//
// Gating copies the self-gate pattern from agentSpawnTool.execute() (approval
// 'none' on the tool; a PermissionRequest is built in execute() and awaited via
// deps.requestPermission, wired to the PermissionGate in index.ts).

import {
  ChatMeta,
  GateDecisionResult,
  PermissionRequest,
  Tool,
  RawUIEvent,
} from '../../shared/types';
import { CharacterStore } from '../characters';
import { ChatStore } from '../chat-store';
import { MultiAgentManager } from '../multi-agent';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';

/** D9: the LLM's optional per-call approval wait (undefined = global default). */
function requestedWait(input: Record<string, unknown>): number | undefined {
  const v = input?.approval_wait_seconds;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface CharacterToolsDeps {
  /** The unified character store (characters/*.json). */
  characters: CharacterStore;
  /** The chat store (load/save the current chat). */
  chats: ChatStore;
  /** The id of the chat the calling agent is in (the tools operate on it). */
  getChatId: () => string | null;
  /**
   * Suspend until the user decides on a membership/main-character request.
   * Wired to the PermissionGate in index.ts (chatId stamped by the caller).
   * Returns the decision; 'always' is persisted for the request's rememberKey.
   */
  requestPermission: (req: PermissionRequest) => Promise<GateDecisionResult>;
  /** Emit a UIEvent to the renderer (wired to index.ts's emit). */
  emit: (e: RawUIEvent) => void;
  /**
   * The multi-agent manager — used for the persistent system notices
   * (postSystemNotice) and to flag in-flight group loops for an order re-sync
   * (noteMembershipChange, spec B.4).
   */
  manager: MultiAgentManager;
  /**
   * Switch a chat's main character (index.ts setChatCharacter): validates the
   * name, sets chat.characterId, swaps participants[0] for 1-on-1 chats, saves,
   * emits 'character-changed' + 'group-updated', and rebuilds the idle agent.
   * Returns null when the character is unknown.
   */
  setMain: (chatId: string, name: string) => ChatMeta | null;
  /**
   * The requesting participant's name (group chats: the character CALLING the
   * tool — stamped as the PermissionRequest's agentId so the gate's per-
   * character auto-approve hook matches ITS card's autoApprovedTools). Omitted
   * = 'main' (a 1-on-1 chat's main agent, whose permissions resolve via the
   * chat's current main character in index.ts).
   */
  agentName?: string;
}

/** A tool result: plain text content, flagged as an error when `error`. */
function result(content: string, error?: string): { content: string; isError?: boolean } {
  return error ? { content: error, isError: true } : { content };
}

/** The current chat (or a friendly error). */
function currentChat(deps: CharacterToolsDeps): ChatMeta | null {
  const chatId = deps.getChatId();
  if (!chatId) return null;
  return deps.chats.loadChat(chatId);
}

/** A stable, unique request id for a self-gated tool call. */
function reqId(prefix: string, name: string): string {
  return `${prefix}-${name.replace(/[^\w-]/g, '_')}-${Date.now().toString(36)}`;
}

/** Build the character_* tools (ST-style in-chat group management). */
export function createCharacterTools(deps: CharacterToolsDeps): {
  characterAddTool: Tool;
  characterRemoveTool: Tool;
  characterSetMainTool: Tool;
} {
  const { characters, chats } = deps;

  // --- character_add ---------------------------------------------------------
  const characterAddTool: Tool = {
    name: 'character_add',
    description:
      'Adds a stored character to THIS chat (it joins the conversation right ' +
      'here — no new chat is created). If this is a 1-on-1 chat with a ' +
      'different character, it converts into a group chat. Use agent_list to ' +
      'see available characters and who is already in the chat. Requires the ' +
      "user's permission (allow / deny / always).",
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The character\'s name (exactly as listed by agent_list).',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'join-chat'.
    approval: 'none',
    async execute(input: { name?: string; approval_wait_seconds?: number }): Promise<{
      content: string;
      isError?: boolean;
    }> {
      const name = (input?.name ?? '').trim();
      if (!name) return result('', 'Missing required argument: name.');

      const chat = currentChat(deps);
      if (!chat) return result('', 'No chat is open to add a character to.');

      // Validate the character exists in the store.
      if (!characters.get(name)) {
        const names = characters.list().map((c) => c.name).join(', ');
        return result(
          '',
          `Unknown character "${name}". Available characters: ${names || '(none)'}.`
        );
      }

      // Already in the chat — nothing to do (a non-error, so the LLM can move on).
      const parts = chat.participants ?? [];
      if (parts.includes(name)) {
        return result(`"${name}" is already in this chat.`);
      }

      // Gate: ask the user for permission to add (kind 'join-chat'). A
      // remembered 'always' (per character name) resolves immediately.
      const req: PermissionRequest = {
        id: reqId('char-add', name),
        kind: 'join-chat',
        toolName: 'character_add', // Item 19: per-agent auto-approve matching
        summary: `Add character "${name}" to this chat`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
        detail:
          `The assistant wants to pull the character "${name}" into the current ` +
          'chat so it can join the conversation.',
        agentId: deps.agentName ?? 'main',
        rememberKey: `char-join:${name}`,
      };
      const decision = await deps.requestPermission(req);
      if (decision === 'deny') {
        return result(
          '',
          `The user denied adding "${name}" to the chat. Continue without it.`
        );
      }

      // Add the participant + extend the explicit group order (when set).
      chat.participants = [...parts, name];
      if (chat.group?.order && !chat.group.order.includes(name)) {
        chat.group.order = [...chat.group.order, name];
      }
      chats.saveChat(chat);

      // Persistent notice + renderer refresh + in-flight loop re-sync (B.4).
      deps.manager.postSystemNotice(chat, `👥 ${name} joined the chat.`);
      deps.emit({ type: 'group-updated', chatId: chat.id });
      deps.manager.noteMembershipChange(chat.id);

      return result(`👥 ${name} joined the chat.`);
    },
  };

  // --- character_remove ------------------------------------------------------
  const characterRemoveTool: Tool = {
    name: 'character_remove',
    description:
      'Removes a character from THIS chat (it leaves the conversation; the ' +
      'chat is NOT deleted). The last remaining member cannot be removed. ' +
      'Requires the user\'s permission (allow / deny / always).',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The character\'s name to remove from the chat.',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'leave-chat'.
    approval: 'none',
    async execute(input: { name?: string; approval_wait_seconds?: number }): Promise<{
      content: string;
      isError?: boolean;
    }> {
      const name = (input?.name ?? '').trim();
      if (!name) return result('', 'Missing required argument: name.');

      const chat = currentChat(deps);
      if (!chat) return result('', 'No chat is open to remove a character from.');

      const parts = chat.participants ?? [];
      if (!parts.includes(name)) {
        return result(
          '',
          `"${name}" is not in this chat. Members: ${parts.join(', ') || '(none)'}.`
        );
      }
      if (parts.length <= 1) {
        return result(
          '',
          `Cannot remove "${name}": it is the only member of this chat.`
        );
      }

      // Gate: ask the user for permission to remove (kind 'leave-chat').
      const req: PermissionRequest = {
        id: reqId('char-remove', name),
        kind: 'leave-chat',
        toolName: 'character_remove', // Item 19: per-agent auto-approve matching
        summary: `Remove character "${name}" from this chat`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
        detail:
          `The assistant wants to remove the character "${name}" from the current ` +
          'chat. The chat itself is not deleted.',
        agentId: deps.agentName ?? 'main',
        rememberKey: `char-remove:${name}`,
      };
      const decision = await deps.requestPermission(req);
      if (decision === 'deny') {
        return result(
          '',
          `The user denied removing "${name}" from the chat. It stays in the chat.`
        );
      }

      // Remove from participants + the explicit group order; re-anchor the main
      // character when the removed member was the anchor.
      chat.participants = parts.filter((p) => p !== name);
      if (chat.group?.order) {
        chat.group.order = chat.group.order.filter((p) => p !== name);
      }
      if (chat.characterId === name) {
        chat.characterId = chat.participants[0];
      }
      chats.saveChat(chat);

      deps.manager.postSystemNotice(chat, `👋 ${name} left the chat.`);
      deps.emit({ type: 'group-updated', chatId: chat.id });
      deps.manager.noteMembershipChange(chat.id);

      return result(`👋 ${name} left the chat.`);
    },
  };

  // --- character_set_main ----------------------------------------------------
  const characterSetMainTool: Tool = {
    name: 'character_set_main',
    description:
      'Makes an in-chat character the MAIN one for THIS chat — the one you are ' +
      'primarily talking to (it becomes the anchor of the conversation). The ' +
      'character must already be in the chat (use character_add first). ' +
      "Requires the user's permission (allow / deny / always).",
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The in-chat character\'s name to make the main one.',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['name'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'set-main'.
    approval: 'none',
    async execute(input: { name?: string; approval_wait_seconds?: number }): Promise<{
      content: string;
      isError?: boolean;
    }> {
      const name = (input?.name ?? '').trim();
      if (!name) return result('', 'Missing required argument: name.');

      const chat = currentChat(deps);
      if (!chat) return result('', 'No chat is open to change the main character of.');

      // The character must exist in the store AND be a member of this chat.
      if (!characters.get(name)) {
        const names = characters.list().map((c) => c.name).join(', ');
        return result(
          '',
          `Unknown character "${name}". Available characters: ${names || '(none)'}.`
        );
      }
      const parts = chat.participants ?? [];
      if (!parts.includes(name)) {
        return result(
          '',
          `"${name}" is not in this chat (members: ${parts.join(', ') || '(none)'}). ` +
            'Add it with character_add first.'
        );
      }

      // Gate: ask the user for permission to switch the main (kind 'set-main').
      const req: PermissionRequest = {
        id: reqId('char-main', name),
        kind: 'set-main',
        toolName: 'character_set_main', // Item 19: per-agent auto-approve matching
        summary: `Make "${name}" the main character of this chat`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
        detail:
          `The assistant wants to switch the current chat's main character to ` +
          `"${name}" — it becomes the character you are primarily talking to.`,
        agentId: deps.agentName ?? 'main',
        rememberKey: `char-main:${name}`,
      };
      const decision = await deps.requestPermission(req);
      if (decision === 'deny') {
        return result(
          '',
          `The user denied making "${name}" the main character. The current main stays.`
        );
      }

      // setChatCharacter validates again + saves + emits + rebuilds the idle
      // agent (1-on-1 chats). Returns null only for an unknown character,
      // which cannot happen after the store check above.
      const updated = deps.setMain(chat.id, name);
      if (!updated) {
        return result('', `Could not set "${name}" as the main character.`);
      }

      return result(`The main character of this chat is now ${name}.`);
    },
  };

  return { characterAddTool, characterRemoveTool, characterSetMainTool };
}
