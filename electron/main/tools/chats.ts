// Phase 5: agent access to other chats.
//
// Two tools, registered in createAgent() (index.ts):
//  - `list_chats` (ungated): lists the calling agent's saved chats (id, title,
//    message count, updatedAt) so the model can find a chat to read. It only
//    exposes titles/metadata, so it does not prompt.
//  - `read_chat` (gated): returns another chat's condensed message history.
//    It is SELF-gated: execute() builds a PermissionRequest of kind
//    'chat-access' (informative summary/detail, rememberKey
//    `chat-access:<chatId>`) and suspends on the PermissionGate until the user
//    allows/denies. 'Always' is remembered per chat id (persisted in
//    permissions.json) and resolves with no prompt on later reads.
//
// Both tools carry registry `approval: 'none'`: the agent loop's generic
// gating (kind 'tool', summary "Run tool …") is bypassed so read_chat can
// present the richer chat-access prompt. Self-gating also covers the MCP-host
// path, which would otherwise prompt with the generic kind.

import {
  ChatMeta,
  ChatMessage,
  GateDecisionResult,
  PermissionRequest,
  Tool,
} from '../../shared/types';
import { ChatStore } from '../chat-store';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';

/** D9 (item 27): the LLM's optional per-call approval wait (undefined = global default). */
function requestedWait(input: Record<string, unknown>): number | undefined {
  const v = input?.approval_wait_seconds;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export interface ChatToolsDeps {
  /** The chat store (data source for list/read). */
  store: ChatStore;
  /** The calling agent's id (scopes list_chats; 'main' today). */
  agentId: string;
  /**
   * Suspend until the user decides on a chat-access request (wired to the
   * PermissionGate in index.ts). Returns the decision; 'always' is persisted
   * by the gate for the request's rememberKey.
   */
  requestChatAccess: (req: PermissionRequest) => Promise<GateDecisionResult>;
  /**
   * Phase 6: suspend until the user decides on a new-chat request
   * (wired to the same PermissionGate in index.ts). Returns the decision;
   * 'always' is persisted by the gate for the request's rememberKey.
   */
  requestNewChat: (req: PermissionRequest) => Promise<GateDecisionResult>;
  /**
   * Phase 6: perform the chat rotation (wired to index.ts): save
   * the current chat, create a fresh ChatMeta, clear the agent's history,
   * and emit the `chat-rotated` UIEvent. Returns the new chat's id.
   */
  rotateChat: (reason: string) => string;
}

/** The text of a message (string or ContentPart[]; image parts are skipped). */
export function messageText(m: ChatMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join(' ');
}

/** Cap so a very long chat cannot blow up the model's context. */
const MAX_TRANSCRIPT_CHARS = 20000;

/**
 * Condense a chat's history into a readable transcript for the model:
 * user/assistant text turns only (tool calls/results are noise for recall).
 */
function condenseChat(chat: ChatMeta): string {
  const lines: string[] = [];
  for (const m of chat.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = messageText(m).trim();
    if (!text) continue;
    lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  let out = lines.join('\n\n');
  if (out.length > MAX_TRANSCRIPT_CHARS) {
    out = out.slice(0, MAX_TRANSCRIPT_CHARS) + '\n\n[truncated — the chat is longer than the limit]';
  }
  return out;
}

/** Build the list_chats + read_chat tools + start_new_chat. */
export function createChatTools(deps: ChatToolsDeps): {
  listChatsTool: Tool;
  readChatTool: Tool;
  startNewChatTool: Tool;
} {
  const { store, agentId } = deps;

  const listChatsTool: Tool = {
    name: 'list_chats',
    description:
      "Lists this agent's saved chats (id, title, message count, last-updated time), most recent first. Use this to find a past chat, then read_chat(id) to read its content (reading requires the user's permission).",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      const chats = store.listChats(agentId);
      if (chats.length === 0) {
        return { content: 'There are no saved chats yet.' };
      }
      const lines = chats.map((c) => {
        const updated = new Date(c.updatedAt).toISOString();
        return `- ${c.id}: "${c.title}" — ${c.messages.length} message(s), updated ${updated}`;
      });
      return {
        content:
          `Saved chats (${chats.length}), most recent first:\n` +
          lines.join('\n') +
          '\n\nUse read_chat(id) to read a chat\'s content (the user must allow it).',
      };
    },
  };

  const readChatTool: Tool = {
    name: 'read_chat',
    description:
      "Reads the message history of a saved chat by id (see list_chats) and returns a condensed transcript of the conversation. Requires the user's permission (allow / deny / always).",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The chat id to read (see list_chats).' },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['id'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'chat-access' (see file header).
    approval: 'none',
    async execute(input: { id?: string; approval_wait_seconds?: number }): Promise<{ content: string; isError?: boolean }> {
      const id = input?.id;
      if (!id || typeof id !== 'string') {
        return { content: 'Missing required argument: id (the chat id to read).', isError: true };
      }
      const chat = store.loadChat(id);
      if (!chat) {
        return {
          content: `No chat found with id "${id}". Use list_chats to see the available chats.`,
          isError: true,
        };
      }
      // Gate: ask the user for permission to read this chat. A remembered
      // 'always' (per chat id) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `chat-access-${id}-${Date.now().toString(36)}`,
        kind: 'chat-access',
        toolName: 'read_chat', // Item 19: per-agent auto-approve matching
        summary: `Read chat "${chat.title}"`,
        detail: `The assistant wants to read the conversation history of chat "${chat.title}" (${id}).`,
        agentId,
        rememberKey: `chat-access:${id}`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
      };
      const decision = await deps.requestChatAccess(req);
      if (decision === 'deny') {
        return {
          content: `The user denied access to chat "${chat.title}". Do not try to read it again.`,
          isError: true,
        };
      }
      const transcript = condenseChat(chat);
      if (!transcript) {
        return { content: `Chat "${chat.title}" has no messages.` };
      }
      return {
        content: `Chat "${chat.title}" (${id}, ${chat.messages.length} messages):\n\n${transcript}`,
      };
    },
  };

  // Phase 6: start a fresh chat when the current context is no
  // longer relevant. SELF-gated in execute() with kind 'new-chat' (see file
  // header): the prompt carries the agent's stated reason, and a per-reason
  // rememberKey lets the user choose 'always' for a recurring reason. On
  // approval, deps.rotateChat() (wired to index.ts) saves the current chat,
  // creates a new ChatMeta, clears the agent's history, and emits the
  // `chat-rotated` UIEvent. The tool then signals the agent loop (via
  // ctx.onChatRotated) to end the current task cleanly — the new chat begins
  // with the user's next message.
  const startNewChatTool: Tool = {
    name: 'start_new_chat',
    description:
      "Starts a fresh chat (clearing the conversation context) when the current context is no longer relevant to what the user is asking. The old chat is saved first. Requires the user's permission (allow / deny / always). After a successful rotation, stop: the new chat begins with the user's next message.",
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description:
            'Why the current context is no longer relevant (shown to the user in the permission prompt).',
        },
        approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
      },
      required: ['reason'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'new-chat' (see file header).
    approval: 'none',
    async execute(
      input: { reason?: string; approval_wait_seconds?: number },
      ctx: { onChatRotated?: () => void }
    ): Promise<{ content: string; isError?: boolean }> {
      const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
      if (!reason) {
        return {
          content: 'Missing required argument: reason (why the current context is no longer relevant).',
          isError: true,
        };
      }
      // Gate: ask the user for permission to start a fresh chat. A remembered
      // 'always' (per reason) resolves immediately with no prompt.
      const req: PermissionRequest = {
        id: `new-chat-${Date.now().toString(36)}`,
        kind: 'new-chat',
        toolName: 'start_new_chat', // Item 19: per-agent auto-approve matching
        summary: `Start a new chat (reason: ${reason})`,
        requestedWaitSeconds: requestedWait(input), // D9 (item 27)
        detail:
          `The assistant wants to start a fresh chat because: ${reason}\n` +
          'The current chat will be saved first, then the conversation context is cleared. ' +
          'The new chat begins with your next message.',
        agentId,
        rememberKey: `new-chat:${reason}`,
      };
      const decision = await deps.requestNewChat(req);
      if (decision === 'deny') {
        return {
          content:
            'The user denied starting a new chat. Continue in the current chat.',
          isError: true,
        };
      }
      const newChatId = deps.rotateChat(reason);
      // End the current task cleanly: the agent loop stops (no further LLM
      // call, nothing appended to the cleared history). The new chat begins
      // with the user's next message.
      ctx.onChatRotated?.();
      return {
        content:
          `A new chat has started (id ${newChatId}); the previous chat was saved. ` +
          'The current task is now complete — do not call any more tools. ' +
          'The new chat will begin with the user\'s next message.',
      };
    },
  };

  return { listChatsTool, readChatTool, startNewChatTool };
}
