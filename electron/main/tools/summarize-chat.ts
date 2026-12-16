// summarize_chat: compress the older part of a chat into a short digest before
// rotation (saves context).
//
// Registered in createAgent() (index.ts), following the factory pattern of
// tools/chats.ts + tools/tasks.ts. approval: 'none' (read-only — it does NOT
// mutate the chat history; it only produces a digest the model can use).
//
//   summarize_chat(chat_id?, focus?, keep_recent?) ->
//     { ok, digest, messages_covered, tokens_before?, tokens_after? }
//
// Behavior:
//  - Defaults to the CURRENT chat; pass chat_id to summarize a specific saved
//    chat (see list_chats).
//  - Takes the OLDER messages — everything except the most recent `keep_recent`
//    (default 10) — and compresses them into a short digest.
//  - Prefers an LLM call (a short, non-streaming completion) with a prompt that
//    preserves decisions, open questions, artifacts, and task state. Falls back
//    to a deterministic compression (a compact transcript) when the LLM call
//    fails or returns nothing.
//  - tokens_before = estimated tokens of the older messages; tokens_after =
//    estimated tokens of the digest (shows the savings).
//  - The chat history is NOT modified.

import { ChatMessage, Tool } from '../../shared/types';
import { ChatStore } from '../chat-store';
import { LLMClient } from '../llm';
import { estimateTokens } from '../tokens';
import { messageText } from './chats';

/** Default number of most-recent messages to keep out of the digest. */
const DEFAULT_KEEP_RECENT = 10;
/** Cap so a very long older history cannot blow up the summarization call. */
const MAX_TRANSCRIPT_CHARS = 20000;
/** Per-message text cap for the deterministic fallback. */
const FALLBACK_LINE_CHARS = 200;

export interface SummarizeChatToolsDeps {
  /** The chat store (to load a specific chat by id). */
  store: ChatStore;
  /** The current chat's id (null when there is none). */
  getChatId: () => string | null;
  /** The current chat's live message history (fresher than the store). */
  getCurrentMessages: () => ChatMessage[];
  /** The LLM client (for the non-streaming summarization call). */
  llm: LLMClient;
}

/** Build a readable transcript of the given messages (user/assistant turns). */
function toTranscript(messages: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = messageText(m).trim();
    if (!text) continue;
    lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  let out = lines.join('\n\n');
  if (out.length > MAX_TRANSCRIPT_CHARS) {
    out = out.slice(0, MAX_TRANSCRIPT_CHARS) + '\n\n[truncated — the history is longer than the limit]';
  }
  return out;
}

/**
 * Deterministic fallback compression: a compact transcript of the older
 * messages (each turn truncated), used when the LLM call is unavailable.
 */
function deterministicDigest(messages: ChatMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = messageText(m).trim().replace(/\s+/g, ' ');
    if (!text) continue;
    const short = text.length > FALLBACK_LINE_CHARS ? text.slice(0, FALLBACK_LINE_CHARS) + '…' : text;
    lines.push(`- ${m.role === 'user' ? 'User' : 'Assistant'}: ${short}`);
  }
  if (lines.length === 0) return '(no user/assistant messages to summarize)';
  let out = lines.join('\n');
  if (out.length > MAX_TRANSCRIPT_CHARS) {
    out = out.slice(0, MAX_TRANSCRIPT_CHARS) + '\n[truncated]';
  }
  return out;
}

/** Build the summarize_chat tool. */
export function createSummarizeChatTools(deps: SummarizeChatToolsDeps): { summarizeChatTool: Tool } {
  const summarizeChatTool: Tool = {
    name: 'summarize_chat',
    description:
      'Compress the older part of a chat into a short digest (to save context before a rotation). ' +
      'Defaults to the current chat; pass chat_id to summarize a specific saved chat (see list_chats). ' +
      'It summarizes everything except the most recent `keep_recent` messages (default 10) into a brief digest ' +
      'that preserves decisions, open questions, artifacts, and task state. Optionally pass `focus` to narrow it. ' +
      'Returns {ok, digest, messages_covered, tokens_before, tokens_after}. It does NOT modify the chat history.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Optional chat id to summarize (default: the current chat).' },
        focus: { type: 'string', description: 'Optional: what the digest should focus on (e.g. "decisions about the API").' },
        keep_recent: {
          type: 'number',
          description: 'Optional: how many most-recent messages to EXCLUDE from the digest (default 10).',
        },
      },
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: {
      chat_id?: string;
      focus?: string;
      keep_recent?: number;
    }): Promise<{ content: string; isError?: boolean }> {
      // Resolve the chat + its messages.
      let messages: ChatMessage[];
      let chatLabel: string;
      const chatId = input?.chat_id;
      if (chatId && typeof chatId === 'string') {
        const chat = deps.store.loadChat(chatId);
        if (!chat) {
          return { content: `No chat with id "${chatId}". Use list_chats to find a chat id.`, isError: true };
        }
        messages = chat.messages;
        chatLabel = chatId;
      } else {
        const currentId = deps.getChatId();
        if (!currentId) {
          return { content: 'There is no current chat to summarize.', isError: true };
        }
        messages = deps.getCurrentMessages();
        chatLabel = currentId;
      }

      if (messages.length === 0) {
        return { content: `Chat ${chatLabel} has no messages to summarize.`, isError: true };
      }

      // Split into older (to summarize) + recent (kept out).
      const keepRecent =
        typeof input?.keep_recent === 'number' && isFinite(input.keep_recent) && input.keep_recent >= 0
          ? Math.floor(input.keep_recent)
          : DEFAULT_KEEP_RECENT;
      const older = messages.slice(0, Math.max(0, messages.length - keepRecent));
      if (older.length === 0) {
        return {
          content:
            `Nothing to summarize: the chat has ${messages.length} message(s), all within the most recent ` +
            `${keepRecent}. Increase keep_recent or the chat must be longer.`,
          isError: true,
        };
      }

      const tokensBefore = estimateTokens(older);
      const transcript = toTranscript(older);
      const focus = input?.focus && typeof input.focus === 'string' ? input.focus.trim() : '';

      // Prefer an LLM call; fall back to deterministic compression.
      let digest = '';
      let method: 'llm' | 'fallback' = 'llm';
      try {
        const controller = new AbortController();
        const system =
          'You are compressing the older part of a conversation into a short digest so it can be dropped from ' +
          'context. Summarize concisely, preserving: decisions made, open questions, artifacts (file paths, ' +
          'commands, URLs, code), and task state (what is done vs. pending). Be brief — a few sentences or a ' +
          'short bullet list. Do not add new information.' +
          (focus ? `\nFocus especially on: ${focus}.` : '');
        const out = await deps.llm.complete(
          [
            { role: 'system', content: system },
            { role: 'user', content: transcript },
          ],
          controller.signal
        );
        if (out && out.trim()) {
          digest = out.trim();
        }
      } catch {
        /* fall through to the deterministic fallback */
      }
      if (!digest) {
        method = 'fallback';
        digest = deterministicDigest(older);
      }

      const tokensAfter = estimateTokens([{ role: 'assistant', content: digest }]);
      const result = {
        ok: true,
        chat_id: chatLabel,
        digest,
        messages_covered: older.length,
        tokens_before: tokensBefore,
        tokens_after: tokensAfter,
        method,
      };
      return { content: JSON.stringify(result) };
    },
  };

  return { summarizeChatTool };
}
