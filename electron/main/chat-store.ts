// Phase 5: chat persistence.
//
// One JSON file per chat in `Storage.chatsDir` (`chats/<chatId>.json`),
// written via `Storage.chatPath(id)`. Each file holds a full ChatMeta:
// metadata (id, agentId, projectId, title, createdAt, updatedAt) + the
// message history (ChatMessage[]) + attachment references (ChatAttachmentRef[]
// — the durable files themselves live under `attachments/<id>/` from Phase 4).
//
// The store is deliberately simple and synchronous (chat files are small and
// writes are debounced by the caller — see index.ts). All methods are safe to
// call before `Storage.ensureDirs()` has run (each write creates the dir).
//
// Item 13 (persistence hardening):
//  • `saveChat` NEVER writes a chat with zero messages — a file on disk always
//    has at least one message, so title-only/empty chat files cannot be
//    created (the title is derived from the first user message, so a file
//    that exists always has content to back its title).
//  • Writes are atomic (temp file + rename): a crash mid-write can never
//    leave a truncated/empty `<id>.json` — at worst a stale `<id>.json.tmp`
//    remains, which `pruneEmptyChats()` removes on startup.
//  • `loadChat` handles corrupt/empty files gracefully: the bad file is
//    backed up to `<id>.json.corrupt-<timestamp>` and null is returned (the
//    app never crashes on a corrupt chat file).
//  • `pruneEmptyChats()` (called once at startup) deletes stale empty chat
//    files left behind by older versions and any leftover `.tmp` files.

import * as fs from 'fs';
import * as path from 'path';
import { ChatAttachmentRef, ChatMeta, ChatMessage } from '../shared/types';
import { loadConfig } from './config';
import { Storage } from './storage';

/** Generate a fresh chat id (timestamp + random suffix, filesystem-safe). */
function nextChatId(): string {
  return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Generate a fresh project id (timestamp + random suffix, filesystem-safe).
 * A project id scopes the shared task list (tasks/<projectId>.json) and
 * SURVIVES start_new_chat rotation — a rotated chat inherits the previous
 * chat's projectId so the checklist keeps working across rotations.
 */
export function nextProjectId(): string {
  return `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Item 17: ensure every message in the chat has a stable id (backfilling
 * missing ones in place). Ids are assigned once and never change, so the
 * renderer can address a specific bubble for edit/delete.
 */
export function ensureMessageIds(chat: ChatMeta): void {
  for (const m of chat.messages) {
    if (!m.id) m.id = `msg-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  }
}

/**
 * Derive a display title from a chat's first user message (agent-generated
 * titles replace this later). First non-empty line, truncated
 * to 60 chars.
 */
export function deriveTitle(messages: ChatMessage[]): string {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    let text = '';
    if (typeof m.content === 'string') {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      text = m.content
        .filter((p) => p.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text as string)
        .join(' ');
    }
    const line = text.trim().split('\n')[0]?.trim();
    if (line) {
      return line.length > 60 ? line.slice(0, 57) + '…' : line;
    }
  }
  return 'New chat';
}

/**
 * The chat store: create / save / load / list / delete chats on disk.
 *
 * - `createChat(agentId?, projectId?)` builds a fresh ChatMeta (NOT yet
 *   written to disk — the first save happens when the first message
 *   completes, so a chat that never gets a message leaves no file behind).
 *   `projectId` is the stable task-list scope; when omitted a fresh one is
 *   generated (a rotation passes the previous chat's projectId to inherit it).
 * - `saveChat(chat)` writes the whole chat (atomic: temp file + rename) and
 *   refreshes `updatedAt` / `title` from the messages. A chat with zero
 *   messages is NOT written (Item 13: no title-only/empty chat files).
 * - `loadChat(id)` reads one chat (null when missing/corrupt). A corrupt
 *   file is backed up to `<id>.json.corrupt-<ts>` before being skipped.
 *   Backfills `projectId` for files written before the field existed.
 * - `listChats(agentId?)` returns metadata for every chat, sorted by
 *   `updatedAt` descending (optionally filtered by agent). Corrupt and
 *   empty files are skipped.
 * - `getMostRecent(agentId?)` returns the most recently updated chat (or null).
 * - `deleteChat(id)` removes the chat file.
 * - `pruneEmptyChats()` deletes stale empty chat files + leftover `.tmp`
 *   files (call once at startup).
 */
export class ChatStore {
  /**
   * Create a fresh (unsaved) chat. `agentId` defaults to 'main'. `projectId`
   * is inherited when provided (rotation); otherwise a fresh one is generated.
   * `opts` (multi-agent, agent pool) carries the spawned-chat fields
   * (participants, spawnedBy, spawnedAgent) for a 3-participant group chat.
   */
  createChat(
    agentId = 'main',
    projectId?: string,
    opts?: {
      participants?: string[];
      spawnedBy?: string;
      spawnedAgent?: string;
      /** ST-style rework: the main character this chat talks to. */
      characterId?: string;
    }
  ): ChatMeta {
    const now = Date.now();
    const chat: ChatMeta = {
      id: nextChatId(),
      agentId,
      projectId: projectId ?? nextProjectId(),
      title: 'New chat',
      createdAt: now,
      updatedAt: now,
      messages: [],
      attachments: [],
    };
    // ST-style rework: the main character (1-on-1 partner / group anchor).
    if (opts?.characterId) {
      chat.characterId = opts.characterId;
      // A fresh 1-on-1 chat's single participant is its main character.
      if (!chat.participants || chat.participants.length === 0) {
        chat.participants = [opts.characterId];
      }
    }
    // Multi-agent (agent pool): a spawned chat carries its participants +
    // spawn lineage (the user is implicit; participants are agent names).
    if (opts?.participants && opts.participants.length > 0) {
      chat.participants = opts.participants;
    }
    if (opts?.spawnedBy) chat.spawnedBy = opts.spawnedBy;
    if (opts?.spawnedAgent) chat.spawnedAgent = opts.spawnedAgent;
    return chat;
  }

  /**
   * Persist a chat (atomic write to `chats/<id>.json`). Refreshes `updatedAt`
   * (to the current time) and, when the title is still the default, derives
   * it from the first user message. Returns the saved chat.
   *
   * Item 13: a chat with ZERO messages is never written. This is the
   * defense-in-depth guarantee against title-only/empty chat files: the
   * title is derived from the first user message, so a file that exists on
   * disk always has at least one message. (Callers that save a chat before
   * its first message — e.g. a group-settings change on a brand-new chat —
   * are silently no-ops here.)
   */
  saveChat(chat: ChatMeta): ChatMeta {
    if (!chat.messages || chat.messages.length === 0) return chat;
    ensureMessageIds(chat); // Item 17: backfill ids before persisting
    chat.updatedAt = Date.now();
    if (chat.title === 'New chat' || !chat.title) {
      chat.title = deriveTitle(chat.messages);
    }
    const p = Storage.chatPath(chat.id);
    try {
      fs.mkdirSync(Storage.chatsDir, { recursive: true });
      // Atomic write: serialize to a temp file, then rename over the target.
      // rename(2) is atomic on POSIX, so a crash mid-write can never leave a
      // truncated/empty <id>.json — at worst a stale <id>.json.tmp remains
      // (pruned on startup by pruneEmptyChats).
      const tmp = `${p}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(chat, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, p);
    } catch (e) {
      console.warn(`[chat-store] failed to save chat ${chat.id}:`, (e as Error).message);
    }
    return chat;
  }

  /**
   * Load one chat by id (null when the file is missing or unreadable).
   * Item 13: a corrupt/empty file is backed up to
   * `<id>.json.corrupt-<timestamp>` (so it can be inspected) and skipped —
   * the app never crashes on a corrupt chat file.
   */
  loadChat(id: string): ChatMeta | null {
    const p = Storage.chatPath(id);
    try {
      if (!fs.existsSync(p)) return null;
      const raw = fs.readFileSync(p, 'utf8');
      let chat: ChatMeta;
      try {
        chat = JSON.parse(raw) as ChatMeta;
      } catch (parseErr) {
        this.quarantineCorruptFile(p, parseErr);
        return null;
      }
      if (!chat || typeof chat.id !== 'string' || !Array.isArray(chat.messages)) {
        this.quarantineCorruptFile(p, new Error('not a valid chat file'));
        return null;
      }
      // Backfill fields added after the file was written (forward compat).
      chat.agentId = chat.agentId ?? 'main';
      // Item 17: backfill per-message ids for files written before ids
      // existed (persisted on the next save).
      ensureMessageIds(chat);
      // Multi-agent (task system): backfill the stable project id so the task
      // list has a scope for pre-existing chats (generated once, persisted on
      // the next save).
      chat.projectId = chat.projectId ?? nextProjectId();
      chat.title = chat.title ?? 'New chat';
      chat.createdAt = chat.createdAt ?? chat.updatedAt ?? Date.now();
      chat.updatedAt = chat.updatedAt ?? chat.createdAt;
      chat.attachments = Array.isArray(chat.attachments) ? chat.attachments : [];
      // Multi-agent (agent pool): backfill participants for pre-existing
      // single-agent chats (defaults to [agentId]; the user is implicit).
      chat.participants = Array.isArray(chat.participants) && chat.participants.length > 0
        ? chat.participants
        : [chat.agentId];
      // ST-style rework: backfill the main character for pre-existing chats.
      // The default comes from config (ui.defaultCharacter, set by migration);
      // a group chat's anchor falls back to its first participant so the
      // 'main' alias and natural-order fallback always have something to
      // resolve to. Persisted on the next save.
      if (!chat.characterId) {
        const defaultName = loadConfig().ui?.defaultCharacter;
        if (defaultName) {
          chat.characterId = defaultName;
        } else if (chat.participants.length > 0) {
          chat.characterId = chat.participants[0];
        }
      }
      return chat;
    } catch (e) {
      console.warn(`[chat-store] failed to load chat ${id}:`, (e as Error).message);
      return null;
    }
  }

  /**
   * Item 13: move a corrupt chat file aside (rename to
   * `<path>.corrupt-<timestamp>`) so it is no longer loaded, while keeping a
   * copy for inspection. Best-effort — a failed quarantine just logs.
   */
  private quarantineCorruptFile(p: string, err: unknown): void {
    const reason = (err as Error)?.message ?? String(err);
    console.warn(`[chat-store] ${p} is corrupt (${reason}) — quarantining`);
    try {
      const backup = `${p}.corrupt-${Date.now()}`;
      fs.renameSync(p, backup);
      console.warn(`[chat-store] corrupt file backed up to ${backup}`);
    } catch (e) {
      console.warn(`[chat-store] failed to quarantine ${p}:`, (e as Error).message);
    }
  }

  /**
   * List every chat (optionally filtered by agent), sorted by `updatedAt`
   * descending (most recent first). Corrupt files are skipped (and
   * quarantined); empty chat files are skipped (stale leftovers — they are
   * removed by pruneEmptyChats on startup).
   */
  listChats(agentId?: string): ChatMeta[] {
    let files: string[];
    try {
      files = fs.readdirSync(Storage.chatsDir);
    } catch {
      return []; // chats dir missing (fresh install) — no chats
    }
    const chats: ChatMeta[] = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -'.json'.length);
      const chat = this.loadChat(id);
      if (!chat) continue;
      // Item 13: never surface an empty chat (stale leftover from the old
      // title-only bug; pruneEmptyChats removes the file on startup).
      if (chat.messages.length === 0) continue;
      if (agentId && chat.agentId !== agentId) continue;
      chats.push(chat);
    }
    chats.sort((a, b) => b.updatedAt - a.updatedAt);
    return chats;
  }

  /** The most recently updated chat (optionally filtered by agent), or null. */
  getMostRecent(agentId?: string): ChatMeta | null {
    return this.listChats(agentId)[0] ?? null;
  }

  /** Delete a chat file (no-op when it does not exist). */
  deleteChat(id: string): boolean {
    const p = Storage.chatPath(id);
    try {
      if (!fs.existsSync(p)) return false;
      fs.unlinkSync(p);
      return true;
    } catch (e) {
      console.warn(`[chat-store] failed to delete chat ${id}:`, (e as Error).message);
      return false;
    }
  }

  /**
   * Item 13: startup cleanup. Deletes stale EMPTY chat files (zero messages —
   * leftovers from the old title-only bug; a brand-new chat that was never
   * messaged is never written in the first place, so only stale files match)
   * and any leftover `<id>.json.tmp` files from an interrupted write.
   * Returns the number of files removed.
   */
  pruneEmptyChats(): number {
    let removed = 0;
    let files: string[];
    try {
      files = fs.readdirSync(Storage.chatsDir);
    } catch {
      return 0; // chats dir missing (fresh install) — nothing to prune
    }
    for (const f of files) {
      const full = path.join(Storage.chatsDir, f);
      try {
        // Leftover temp file from an interrupted atomic write.
        if (f.endsWith('.json.tmp')) {
          fs.unlinkSync(full);
          removed++;
          continue;
        }
        if (!f.endsWith('.json')) continue;
        const raw = fs.readFileSync(full, 'utf8');
        let chat: ChatMeta;
        try {
          chat = JSON.parse(raw) as ChatMeta;
        } catch {
          continue; // corrupt — loadChat quarantines it when it is next loaded
        }
        if (chat && Array.isArray(chat.messages) && chat.messages.length === 0) {
          fs.unlinkSync(full);
          removed++;
          console.warn(`[chat-store] pruned stale empty chat file ${f}`);
        }
      } catch {
        // Unreadable file — leave it for loadChat's quarantine path.
      }
    }
    return removed;
  }
}

/**
 * Rehydrate attachment previews for a loaded chat: for each attachment ref,
 * read `attachments/<id>/meta.json` (written by Phase 4's
 * copyAttachmentToStorage) and attach its `previewUrl` (images: the image
 * data URL; PDFs: the rendered page-1 thumbnail; text: none). Missing/corrupt
 * metas are skipped (the renderer then shows a plain file chip).
 *
 * Returns a map of attachment id → previewUrl (only for refs that have one).
 */
export function rehydrateAttachmentPreviews(
  attachments: ChatAttachmentRef[]
): Map<string, string> {
  const out = new Map<string, string>();
  for (const ref of attachments) {
    try {
      const metaPath = path.join(Storage.attachmentDir(ref.id), 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        previewUrl?: string;
      };
      if (typeof meta.previewUrl === 'string' && meta.previewUrl) {
        out.set(ref.id, meta.previewUrl);
      }
    } catch {
      // No preview for this attachment — the renderer shows a file chip.
    }
  }
  return out;
}
