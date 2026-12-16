// file_read: load a supported file into the chat, the same way the user can
// attach one.
//
// Registered in createAgent() (index.ts), following the factory pattern of
// tools/chats.ts + tools/tasks.ts. approval: 'none' (read-only).
//
//   file_read(path) -> { ok, name, path, kind, size, content? / attachmentId? }
//
// Behavior:
//  - Resolves + validates the path (must be a real file).
//  - Reuses the existing attachment pipeline (attachments.ts) for kind
//    detection, the durable copy, and image/PDF processing — no duplication.
//  - text/code: returns the file's text in `content` (capped at ~100 KB,
//    truncated with a note) AND records the file in the chat's attachments.
//    (Text is read with its own cap so a large text file is truncated rather
//    than rejected by the attachment pipeline's 2 MB limit.)
//  - image: attaches it as an image attachment (the image parts are returned so
//    the LLM can see it; the agent loop auto-records it as a context item) AND
//    records it in the chat's attachments.
//  - pdf: attaches it (extracted text + rendered page images) AND records it.
//
// The file is added to the current chat's attachments (name + path) via
// deps.addAttachment so the chat record carries where the content came from.

import * as fs from 'fs';
import * as path from 'path';
import { ChatAttachmentRef, ContentPart, Tool } from '../../shared/types';
import { detectKind, nextAttachmentId, processFileWithParts } from '../attachments';
import { copyAttachmentToStorage } from '../storage';

/** Cap for the `content` field of a text file (~100 KB). */
const MAX_FILE_READ_BYTES = 100 * 1024;

export interface FileReadToolsDeps {
  /**
   * Add an attachment ref (name + path) to the current chat so the chat record
   * carries where the content came from. Wired to index.ts (pushes to
   * currentChat.attachments + schedules a save).
   */
  addAttachment: (ref: ChatAttachmentRef) => void;
  /**
   * Item 11 (dedup): find an existing attachment for this file (same path, or
   * same name + size) so a re-read reuses the existing record instead of
   * creating a duplicate. Returns the existing ref, or null.
   */
  findExisting?: (path: string, name: string, size: number) => ChatAttachmentRef | null;
}

/** Read a text file's content, capped at `maxBytes` (truncated with a note). */
async function readTextCapped(filePath: string, maxBytes: number): Promise<string> {
  const stat = await fs.promises.stat(filePath);
  if (stat.size <= maxBytes) {
    return fs.promises.readFile(filePath, 'utf8');
  }
  // Read only the first maxBytes (the file is larger than the cap).
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    await fd.read(buf, 0, maxBytes, 0);
    return buf.toString('utf8') + '\n[... truncated at ' + maxBytes + ' bytes ...]';
  } finally {
    await fd.close();
  }
}

/** Build the file_read tool. */
export function createFileReadTools(deps: FileReadToolsDeps): { fileReadTool: Tool } {
  const fileReadTool: Tool = {
    name: 'file_read',
    description:
      'Load a supported file (text/code, image, or PDF) into the chat, the same way the user can attach one. ' +
      'Pass the file path. For text/code files it returns the file content (capped at ~100 KB) so you can read it; ' +
      'for images/PDFs it attaches the file so you can see it. The file is added to the chat\'s attachments. ' +
      'Use this to read a file the user mentions or that you need to inspect.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file path to load (absolute or relative to the working directory).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    approval: 'none',
    async execute(input: { path?: string }): Promise<{ content: string | ContentPart[]; isError?: boolean }> {
      const rawPath = input?.path;
      if (!rawPath || typeof rawPath !== 'string') {
        return { content: 'file_read requires a "path" argument.', isError: true };
      }
      const resolved = path.resolve(rawPath);
      let stat;
      try {
        stat = await fs.promises.stat(resolved);
      } catch {
        return { content: `File not found: ${resolved}`, isError: true };
      }
      if (!stat.isFile()) {
        return { content: `Not a file: ${resolved}`, isError: true };
      }

      const name = path.basename(resolved);
      const kind = detectKind(resolved);
      if (!kind) {
        return {
          content: 'Unsupported file type — only images, PDFs, and text/code files are supported.',
          isError: true,
        };
      }

      // Item 11 (dedup): if this file is already an attachment in the chat
      // (same path, or same name + size), reuse the existing record — no
      // duplicate attachment, no duplicated parts in context.
      const existing = deps.findExisting?.(resolved, name, stat.size) ?? null;
      if (existing) {
        const structured = {
          ok: true,
          name,
          path: resolved,
          kind,
          size: stat.size,
          attachmentId: existing.id,
          alreadyAttached: true,
          note:
            'This file is already attached to the chat (reused the existing attachment — no duplicate). ' +
            'If its content is not currently in context, call reload_attachment("' + existing.id + '") to restore it.',
        };
        return { content: JSON.stringify(structured) };
      }

      if (kind === 'text') {
        // Text: read with its own ~100 KB cap (truncated, not rejected) and make
        // a durable copy so the chat record survives the source being deleted.
        const id = nextAttachmentId();
        try {
          copyAttachmentToStorage(id, resolved, {
            kind,
            name,
            size: stat.size,
            addedAt: Date.now(),
            source: resolved,
          });
        } catch (e: any) {
          console.warn(`[file_read] could not copy ${name} into storage: ${e?.message ?? e}`);
        }
        deps.addAttachment({ id, name, kind, size: stat.size, path: resolved });
        let content: string;
        try {
          content = await readTextCapped(resolved, MAX_FILE_READ_BYTES);
        } catch (e: any) {
          return { content: `Could not read file as text: ${e?.message ?? e}`, isError: true };
        }
        const structured = {
          ok: true,
          name,
          path: resolved,
          kind,
          size: stat.size,
          attachmentId: id,
          content,
        };
        return { content: JSON.stringify(structured) };
      }

      // image / pdf: reuse the attachment pipeline (kind handling + durable copy
      // + image/PDF processing). The parts are returned so the LLM can see them
      // (the agent loop auto-records image parts as a context item).
      const res = await processFileWithParts(resolved);
      if ('error' in res) {
        return { content: res.error, isError: true };
      }
      const { info, parts } = res;
      deps.addAttachment({ id: info.id, name: info.name, kind: info.kind, size: info.size, path: resolved });
      const structured = {
        ok: true,
        name: info.name,
        path: resolved,
        kind: info.kind,
        size: info.size,
        attachmentId: info.id,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(structured) }, ...parts],
      };
    },
  };

  return { fileReadTool };
}
