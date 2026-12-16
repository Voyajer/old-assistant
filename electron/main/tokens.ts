// Phase 5 (Subtask 6): dependency-free token estimation for context management.
//
// A simple heuristic (no tokenizer dependency): ~4 characters per token for
// text (a common approximation for English-ish text), and a fixed estimate
// per image part (a reasonable middle estimate for vision models). Tool-call
// JSON is counted as text. This is good enough to drive a usage meter and
// overflow strategies — it does not need to be exact.

import { ChatMessage, ContentPart } from '../shared/types';

/** ~4 characters per token (common approximation for text). */
export const CHARS_PER_TOKEN = 4;
/** Fixed estimate per image part (middle estimate for vision models). */
export const IMAGE_TOKENS = 1500;
/** Small per-message overhead (role/turn framing tokens). */
const MESSAGE_OVERHEAD = 4;

/** Estimate the tokens for a single ContentPart. */
export function estimatePartTokens(part: ContentPart): number {
  if (part.type === 'image_url') return IMAGE_TOKENS;
  const text = part.text ?? '';
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Estimate the tokens for a single message (content + tool-call JSON). */
export function estimateMessageTokens(msg: ChatMessage): number {
  let tokens = MESSAGE_OVERHEAD;
  if (typeof msg.content === 'string') {
    tokens += Math.ceil(msg.content.length / CHARS_PER_TOKEN);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      tokens += estimatePartTokens(part);
    }
  }
  // Tool-call JSON (assistant messages that request tools).
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      tokens += Math.ceil(tc.function.name.length / CHARS_PER_TOKEN);
      tokens += Math.ceil(tc.function.arguments.length / CHARS_PER_TOKEN);
    }
  }
  return tokens;
}
/**
 * Estimate the total tokens for a list of messages (system prompt + history).
 * Counts text parts, image parts (fixed estimate), and tool-call JSON.
 */
export function estimateTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * Estimate the original byte size of an image part from its data URL
 * (base64 length * 3/4). Used for the size-based image auto-limit and for the
 * context panel's per-item size estimate.
 */
export function estimateImageBytes(part: ContentPart): number {
  const url = part.image_url?.url ?? '';
  const comma = url.indexOf(',');
  const b64 = comma >= 0 ? url.slice(comma + 1) : url;
  return Math.floor(b64.length * 0.75);
}
