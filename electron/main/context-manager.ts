// Phase 5 (Subtask 6): context-overflow strategies.
//
// When the context window is about to fill (used > max * warnThreshold), the
// agent asks the ContextManager to shrink the message list using a configured
// strategy:
//   - 'evict-images': replace old image parts with text placeholders (keep the
//     most-recent N images).
//   - 'summarize': condense the oldest turns into a single system summary via a
//     separate, cheap LLM call (falls back to truncation on failure).
//   - 'truncate': drop the oldest messages (keeping the system prompt + the
//     most-recent messages).
//   - 'cascade' (default): evict-images → summarize → truncate, in order.
//
// All strategies are safe with respect to the OpenAI message structure: they
// never split an assistant tool-call message from its tool results.

import { ChatMessage, ContentPart } from '../shared/types';
import { estimateTokens, estimateMessageTokens, IMAGE_TOKENS } from './tokens';

export type ContextAction = 'none' | 'evicted-images' | 'summarized' | 'truncated' | 'cascade';

export interface ManageOptions {
  /** Fraction of max at which to start acting (default 0.8). */
  warnThreshold: number;
  /** Number of recent messages kept verbatim when summarizing. */
  summarizeKeepRecent: number;
  /** Number of most-recent image parts kept when evicting. */
  imageEvictKeepRecent: number;
  /**
   * Generate a summary of a conversation transcript (a separate, cheap LLM
   * call). Injected by the agent so it can respect the abort signal. When
   * omitted or it throws, summarization falls back to truncation.
   */
  summarize?: (transcript: string) => Promise<string>;
  /**
   * Shared context-budget ledger (plan §3.2): a hard target (tokens) that
   * forces the cascade to act even when `used` is already under the normal
   * warnThreshold target. Used by the overflow retry-once path and by
   * condensing another chat in place. Undefined = normal threshold behavior.
   */
  forcedTarget?: number;
  /**
   * Shared context-budget ledger (plan §3.3): hard cap (tokens) for the
   * transcript sent to the summarize LLM call, so the summary request itself
   * can never overflow the pool. Oldest turns beyond the cap are replaced by
   * a "[…older history omitted]" marker. Undefined = no cap.
   */
  transcriptCapTokens?: number;
}

export interface ManageResult {
  messages: ChatMessage[];
  action: ContextAction;
  /** Estimated tokens freed (>= 0). */
  freed: number;
}

/** The fixed prompt for the summarization LLM call. */
export const SUMMARIZE_PROMPT =
  'Summarize the following conversation history concisely, preserving key facts, decisions, file paths, and task state. Be brief.';

export class ContextManager {
  /**
   * Apply the configured overflow strategy to `messages` (which is over the
   * threshold). Returns the (possibly new) message list, the action taken, and
   * the estimated tokens freed. When `used` is already under the threshold it
   * returns the input unchanged with action 'none'.
   */
  async manage(
    messages: ChatMessage[],
    used: number,
    max: number,
    strategy: string,
    opts: ManageOptions
  ): Promise<ManageResult> {
    // Shared context-budget ledger (plan §3.2): a forced condense passes a
    // forcedTarget so the cascade acts even when `used` is already under the
    // normal warn-threshold target (the overflow retry and the condense-
    // another-chat path both force). A forced condense ALWAYS runs the
    // cascade; a normal call no-ops when already under the target.
    const forced = typeof opts.forcedTarget === 'number';
    const target = forced ? opts.forcedTarget! : max * opts.warnThreshold;
    if (max <= 0 || (!forced && used <= target)) {
      return { messages, action: 'none', freed: 0 };
    }

    switch (strategy) {
      case 'evict-images': {
        const r = this.evictImages(messages, used, target, opts.imageEvictKeepRecent);
        return {
          messages: r.messages,
          action: r.evicted > 0 ? 'evicted-images' : 'none',
          freed: r.freed,
        };
      }
      case 'summarize': {
        return this.summarize(messages, used, target, opts);
      }
      case 'truncate': {
        const r = this.truncate(messages, used, target);
        return {
          messages: r.messages,
          action: r.dropped > 0 ? 'truncated' : 'none',
          freed: r.freed,
        };
      }
      case 'cascade':
      default: {
        return this.cascade(messages, used, target, opts);
      }
    }
  }

  // --- evict-images -----------------------------------------------------------

  /**
   * Walk the messages oldest→newest, replacing image_url parts with a text
   * placeholder until under `target`, but always keeping the most-recent
   * `keepRecent` image parts. Mutates the message objects in place (so shared
   * history objects are updated too).
   */
  private evictImages(
    messages: ChatMessage[],
    used: number,
    target: number,
    keepRecent: number
  ): { messages: ChatMessage[]; evicted: number; freed: number } {
    const originalUsed = used;
    // Collect every image part location in order (oldest → newest).
    const imageLocs: { mi: number; pi: number }[] = [];
    messages.forEach((m, mi) => {
      if (Array.isArray(m.content)) {
        m.content.forEach((p, pi) => {
          if (p.type === 'image_url') imageLocs.push({ mi, pi });
        });
      }
    });
    // The most-recent `keepRecent` images are protected from eviction.
    const protectedKeys = new Set(
      imageLocs.slice(-Math.max(0, keepRecent)).map((l) => l.mi + ':' + l.pi)
    );

    let evicted = 0;
    for (const loc of imageLocs) {
      if (used <= target) break;
      if (protectedKeys.has(loc.mi + ':' + loc.pi)) continue;
      const m = messages[loc.mi];
      if (!Array.isArray(m.content)) continue;
      const part = m.content[loc.pi];
      if (part.type !== 'image_url') continue;
      m.content[loc.pi] = {
        type: 'text',
        text: '[image removed to save context: screenshot]',
      };
      used -= IMAGE_TOKENS;
      evicted += 1;
    }
    return { messages, evicted, freed: Math.max(0, originalUsed - used) };
  }

  // --- summarize --------------------------------------------------------------

  /**
   * Condense the oldest messages (all except the system prompt and the most-
   * recent `summarizeKeepRecent`) into a single system summary message via a
   * separate LLM call. Falls back to truncation when there is nothing to
   * summarize or the LLM call fails.
   */
  private async summarize(
    messages: ChatMessage[],
    used: number,
    target: number,
    opts: ManageOptions
  ): Promise<ManageResult> {
    const keep = Math.max(0, opts.summarizeKeepRecent);
    // Start of the "recent" window (kept verbatim). Must stay after the system
    // prompt (index 0) and must not split an assistant tool-call from its
    // tool results (so back up while the window starts on a tool message).
    let boundary = messages.length - keep;
    // Guard the walk: when keep is 0 (or >= the message count) `boundary`
    // starts at/after the end of the array, where messages[boundary] is
    // undefined and `.role` would throw a TypeError.
    while (boundary > 1 && boundary < messages.length && messages[boundary].role === 'tool') boundary--;
    if (boundary <= 1) {
      // Nothing old to summarize — fall back to truncation.
      const tr = this.truncate(messages, used, target);
      return {
        messages: tr.messages,
        action: tr.dropped > 0 ? 'truncated' : 'none',
        freed: tr.freed,
      };
    }

    const old = messages.slice(1, boundary); // exclude the system prompt
    if (old.length === 0) {
      const tr = this.truncate(messages, used, target);
      return {
        messages: tr.messages,
        action: tr.dropped > 0 ? 'truncated' : 'none',
        freed: tr.freed,
      };
    }

    // Shared context-budget ledger (plan §3.3): cap the transcript so the
    // summarize request itself cannot overflow the pool. Keep the NEWEST turns
    // up to the cap; replace the dropped oldest turns with a marker.
    let transcript = this.toTranscript(old);
    const cap = opts.transcriptCapTokens;
    if (typeof cap === 'number' && cap > 0) {
      transcript = this.capTranscript(old, cap);
    }
    let summary: string;
    try {
      if (!opts.summarize) throw new Error('no summarizer');
      summary = await opts.summarize(transcript);
    } catch {
      // LLM call failed (or aborted) — fall back to truncation.
      const tr = this.truncate(messages, used, target);
      return {
        messages: tr.messages,
        action: tr.dropped > 0 ? 'truncated' : 'none',
        freed: tr.freed,
      };
    }
    if (!summary || !summary.trim()) {
      const tr = this.truncate(messages, used, target);
      return {
        messages: tr.messages,
        action: tr.dropped > 0 ? 'truncated' : 'none',
        freed: tr.freed,
      };
    }

    const summaryMsg: ChatMessage = {
      role: 'system',
      content: 'CONVERSATION SUMMARY (older turns condensed):\n' + summary.trim(),
    };
    const newMessages = [messages[0], summaryMsg, ...messages.slice(boundary)];
    const newUsed = estimateTokens(newMessages);
    return {
      messages: newMessages,
      action: 'summarized',
      freed: Math.max(0, used - newUsed),
    };
  }

  // --- truncate ---------------------------------------------------------------

  /**
   * Drop the oldest messages (keeping the system prompt at index 0) until under
   * `target`. Drops whole tool-call groups (assistant + its tool results) so the
   * message structure stays valid. Mutates `messages` in place.
   */
  private truncate(
    messages: ChatMessage[],
    used: number,
    target: number
  ): { messages: ChatMessage[]; dropped: number; freed: number } {
    const originalUsed = used;
    let i = 1; // never drop the system prompt
    let dropped = 0;
    while (i < messages.length && used > target) {
      const m = messages[i];
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        // Drop the assistant tool-call message together with its tool results.
        let j = i + 1;
        while (j < messages.length && messages[j].role === 'tool') j++;
        let unitTokens = estimateMessageTokens(m);
        for (let k = i + 1; k < j; k++) unitTokens += estimateMessageTokens(messages[k]);
        messages.splice(i, j - i);
        used -= unitTokens;
        dropped += j - i;
        // `i` stays put: the next message is now at index i.
      } else if (m.role === 'tool') {
        // Orphan tool result (should not happen) — skip it rather than drop it
        // alone (that would break the structure).
        i += 1;
      } else {
        // A self-contained user / assistant message.
        used -= estimateMessageTokens(m);
        messages.splice(i, 1);
        dropped += 1;
      }
    }
    return { messages, dropped, freed: Math.max(0, originalUsed - used) };
  }

  // --- cascade ----------------------------------------------------------------

  /** evict-images → (if still over) summarize → (if still over) truncate. */
  private async cascade(
    messages: ChatMessage[],
    used: number,
    target: number,
    opts: ManageOptions
  ): Promise<ManageResult> {
    let cur = messages;
    let curUsed = used;
    let totalFreed = 0;
    let acted = false;
    // Shared context-budget ledger (plan §3.2): a forced condense runs EVERY
    // step (the caller asked for maximum shrinkage); the normal cascade stops
    // as soon as it is under the target.
    const forced = typeof opts.forcedTarget === 'number';

    // Step 1: evict images.
    const ev = this.evictImages(cur, curUsed, target, opts.imageEvictKeepRecent);
    cur = ev.messages;
    curUsed -= ev.freed;
    totalFreed += ev.freed;
    if (ev.evicted > 0) acted = true;
    if (!forced && curUsed <= target) return { messages: cur, action: acted ? 'cascade' : 'none', freed: totalFreed };

    // Step 2: summarize.
    const sum = await this.summarize(cur, curUsed, target, opts);
    cur = sum.messages;
    curUsed -= sum.freed;
    totalFreed += sum.freed;
    if (sum.action !== 'none') acted = true;
    if (!forced && curUsed <= target) return { messages: cur, action: acted ? 'cascade' : 'none', freed: totalFreed };

    // Step 3: truncate (last resort).
    const tr = this.truncate(cur, curUsed, target);
    cur = tr.messages;
    curUsed -= tr.freed;
    totalFreed += tr.freed;
    if (tr.dropped > 0) acted = true;

    return { messages: cur, action: acted ? 'cascade' : 'none', freed: totalFreed };
  }

  // --- helpers ----------------------------------------------------------------

  /** Render a list of messages as a plain-text transcript (for summarization). */
  private toTranscript(messages: ChatMessage[]): string {
    const lines: string[] = [];
    for (const m of messages) {
      let content: string;
      if (typeof m.content === 'string') {
        content = m.content;
      } else if (Array.isArray(m.content)) {
        content = m.content
          .map((p: ContentPart) => (p.type === 'image_url' ? '[image]' : p.text ?? ''))
          .join('\n');
      } else {
        content = '';
      }
      if (m.tool_calls && m.tool_calls.length > 0) {
        const calls = m.tool_calls
          .map((tc) => `${tc.function.name}(${tc.function.arguments})`)
          .join(', ');
        content = (content ? content + '\n' : '') + `[tool calls: ${calls}]`;
      }
      if (m.tool_call_id) {
        content = `[tool result] ` + content;
      }
      // Group chats: assistant messages carry the speaker's display name —
      // use it so attribution survives overflow summarization (user/tool
      // messages have no name and fall back to the role).
      lines.push(`${m.name ?? m.role}: ${content}`);
    }
    return lines.join('\n');
  }

  /**
   * Shared context-budget ledger (plan §3.3): render `messages` as a
   * transcript capped at `cap` tokens. Keeps the NEWEST whole messages up to
   * the cap (a message is never half-included); when older turns are dropped,
   * a "[…older history omitted]" marker prefixes the transcript so the
   * summarizer knows the history continues. Returns the capped transcript.
   */
  capTranscript(messages: ChatMessage[], cap: number): string {
    // Render newest→oldest, accumulating until the cap would be exceeded.
    const kept: string[] = [];
    let used = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const line = this.toTranscript([messages[i]]);
      const lineTokens = estimateTokens([messages[i]]);
      if (used + lineTokens > cap && kept.length > 0) break;
      used += lineTokens;
      kept.unshift(line);
      if (used > cap) break;
    }
    if (kept.length === messages.length) return kept.join('\n');
    return '[…older history omitted]\n' + kept.join('\n');
  }
}
