import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { AttachmentInfo, AttachmentKind, AttachmentRef, ContextItem, ContentPart } from '../shared/types';
import { estimateImageBytes } from './tokens';
import { Storage, copyAttachmentToStorage } from './storage';

/**
 * Phase 4 (Subtask 5): file attachments.
 *
 * The renderer picks files via `attachments:pick` (a native dialog in main) or
 * pastes them via `attachments:paste`. Each file is processed here
 * into ContentPart[] (images → image_url data URLs, PDFs → extracted text +
 * rendered page images, text/code → a fenced text part) and stored in a
 * module-level Map keyed by attachment id. When a task is sent with attachment
 * refs, the agent folds the stored parts into the user message, then the
 * entries are cleared (they live in history now).
 *
 * every processed file is ALSO copied into durable app
 * storage (`Storage.attachmentDir(id)`: `original<ext>` + `meta.json` +
 * `pages/` for rendered PDF pages) so it survives the source being deleted.
 * PDFs render their pages into `pages/` and expose a page-1
 * `previewUrl`. A parallel `contextItems` list records every
 * file/image that enters the conversation context (attachments + screenshots)
 * so the context panel can render thumbnails and the model can
 * unload/reload them.
 */

// --- Limits -----------------------------------------------------------------

/** Images larger than this are rejected (no downscaling — keep it simple). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
/** PDFs larger than this are rejected. */
const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
/** Text files larger than this are rejected. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
/** Extracted PDF text is truncated to this many characters. */
const MAX_PDF_TEXT_CHARS = 20_000;
/** Text file content is truncated to this many characters. */
const MAX_TEXT_CHARS = 20_000;
/** At most this many PDF pages are rendered to images. */
const MAX_PDF_PAGES = 10;
/** pdftotext/pdftoppm timeout (ms). */
const PDF_TOOL_TIMEOUT_MS = 30_000;

// --- Kind detection -----------------------------------------------------------

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.csv', '.log', '.toml', '.ini',
  '.cfg', '.conf', '.xml', '.html', '.htm', '.css', '.sql', '.rb', '.go', '.rs',
  '.c', '.h', '.cpp', '.hpp', '.java', '.kt', '.swift', '.lua', '.pl', '.r',
]);

/** Classify a file by extension. Returns null for unknown/binary files. */
export function detectKind(filePath: string): AttachmentKind | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  return null;
}

/** MIME type for an image extension (for the data URL). */
function imageMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    case '.bmp': return 'image/bmp';
    default: return 'application/octet-stream';
  }
}

/** Extension (with dot) for a data URL's mime, or a fallback. */
function extFromDataUrl(dataUrl: string, fallback = '.png'): string {
  const semi = dataUrl.indexOf(';');
  const mime = dataUrl.slice(5, semi > 0 ? semi : dataUrl.length);
  switch (mime) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    case 'image/bmp': return '.bmp';
    default: return fallback;
  }
}

// --- Processing ---------------------------------------------------------------

/**
 * Process a single picked file into ContentPart[] (or throw with a clear
 * message). Also returns a preview data URL (images: the image; PDFs: the
 * rendered page-1 thumbnail) for the chip / context-panel thumbnail.
 *
 * `id` is the attachment id — for PDFs the rendered pages are written to
 * `Storage.attachmentDir(id)/pages/` so they are durable.
 */
async function processFile(
  filePath: string,
  kind: AttachmentKind,
  id: string
): Promise<{ parts: ContentPart[]; previewUrl?: string }> {
  switch (kind) {
    case 'image':
      return processImage(filePath);
    case 'pdf':
      return processPdf(filePath, id);
    case 'text':
      return processTextFile(filePath);
  }
}

async function processImage(filePath: string): Promise<{ parts: ContentPart[]; previewUrl?: string }> {
  const stat = await fs.promises.stat(filePath);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error('Image is ' + (stat.size / 1024 / 1024).toFixed(1) + ' MB — the limit is 10 MB.');
  }
  const buf = await fs.promises.readFile(filePath);
  const url = 'data:' + imageMime(path.extname(filePath)) + ';base64,' + buf.toString('base64');
  return {
    parts: [{ type: 'image_url', image_url: { url } }],
    previewUrl: url,
  };
}

async function processTextFile(filePath: string): Promise<{ parts: ContentPart[] }> {
  const stat = await fs.promises.stat(filePath);
  if (stat.size > MAX_TEXT_BYTES) {
    throw new Error('File is ' + (stat.size / 1024 / 1024).toFixed(1) + ' MB — the limit for text files is 2 MB.');
  }
  let text: string;
  try {
    text = await fs.promises.readFile(filePath, 'utf8');
  } catch (e: any) {
    throw new Error('Could not read file as UTF-8 text: ' + (e?.message ?? e));
  }
  // Reject files that are clearly binary (NUL bytes in the first chunk).
  if (text.slice(0, 8000).includes('\u0000')) {
    throw new Error('File looks binary — only UTF-8 text files are supported.');
  }
  const name = path.basename(filePath);
  const truncated = text.length > MAX_TEXT_CHARS;
  const body = truncated ? text.slice(0, MAX_TEXT_CHARS) : text;
  const note = truncated ? '\n[... truncated at ' + MAX_TEXT_CHARS + ' chars ...]' : '';
  const content = 'File: ' + name + '\n```\n' + body + '\n```' + note;
  return {
    parts: [{ type: 'text', text: content }],
  };
}

/** Run a poppler-utils command, rejecting with a clear "install poppler-utils" error. */
function runPoppler(cmd: string, args: string[]): Promise<{ stdout: Buffer | string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: PDF_TOOL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          reject(new Error(cmd + ' not found — install poppler-utils (e.g. `sudo apt install poppler-utils`) to attach PDFs.'));
        } else {
          reject(new Error(cmd + ' failed: ' + (String(stderr).trim() || err.message)));
        }
        return;
      }
      resolve({ stdout, stderr: String(stderr) });
    });
  });
}

/**
 * Process a PDF: extract text (pdftotext) and render the first N pages to PNGs
 * (pdftoppm). the rendered pages are written to the attachment's
 * durable `pages/` dir (`Storage.attachmentDir(id)/pages/`) instead of a temp
 * dir, and a page-1 `previewUrl` (data URL) is returned for the thumbnail.
 */
async function processPdf(filePath: string, id: string): Promise<{ parts: ContentPart[]; previewUrl?: string }> {
  const name = path.basename(filePath);
  const stat = await fs.promises.stat(filePath);
  if (stat.size > MAX_PDF_BYTES) {
    throw new Error('PDF is ' + (stat.size / 1024 / 1024).toFixed(1) + ' MB — the limit is 25 MB.');
  }

  // (a) Extract the text (pdftotext). A missing pdftotext is fatal (clear
  // error); a failure on a valid PDF (e.g. a scanned document) is not.
  let text = '';
  try {
    const { stdout } = await runPoppler('pdftotext', ['-layout', filePath, '-']);
    text = stdout.toString('utf8');
  } catch (e: any) {
    if (/not found|install poppler-utils/.test(String(e?.message))) throw e;
    text = '';
  }

  // (b) Render pages to PNGs (pdftoppm -png -r 100, first N pages) into the
  // attachment's durable pages/ dir.
  const pagesDir = path.join(Storage.attachmentDir(id), 'pages');
  await fs.promises.mkdir(pagesDir, { recursive: true });
  const prefix = path.join(pagesDir, 'page');
  let pageImages: string[] = [];
  try {
    await runPoppler('pdftoppm', ['-png', '-r', '100', '-f', '1', '-l', String(MAX_PDF_PAGES), filePath, prefix]);
    pageImages = (await fs.promises.readdir(pagesDir))
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => path.join(pagesDir, f));
  } catch (e: any) {
    if (/not found|install poppler-utils/.test(String(e?.message))) throw e;
    pageImages = [];
  }

  const parts: ContentPart[] = [];
  const truncated = text.length > MAX_PDF_TEXT_CHARS;
  const body = truncated ? text.slice(0, MAX_PDF_TEXT_CHARS) : text;
  if (body.trim()) {
    const header = 'PDF: ' + name + (truncated ? '\n[text truncated at ' + MAX_PDF_TEXT_CHARS + ' chars]' : '');
    parts.push({ type: 'text', text: header + '\n' + body });
  } else {
    parts.push({ type: 'text', text: 'PDF: ' + name + ' (no extractable text — likely a scanned document; see the page images below).' });
  }
  if (pageImages.length > 0) {
    parts.push({ type: 'text', text: 'Rendered ' + pageImages.length + ' of the first ' + MAX_PDF_PAGES + ' pages as images.' });
    for (const img of pageImages) {
      const buf = await fs.promises.readFile(img);
      parts.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + buf.toString('base64') } });
    }
    // the page-1 thumbnail (the first rendered page) is the preview.
    const first = await fs.promises.readFile(pageImages[0]);
    return { parts, previewUrl: 'data:image/png;base64,' + first.toString('base64') };
  }
  parts.push({ type: 'text', text: 'No pages could be rendered to images (pdftoppm unavailable or failed).' });
  return { parts };
}

// --- Module-level stores --------------------------------------------------------

/**
 * Processed attachments awaiting the next send: id → { parts, previewUrl }.
 * `previewUrl` is the chip / context-panel thumbnail (images: the
 * image; PDFs: the rendered page-1).
 */
interface StoredAttachment {
  parts: ContentPart[];
  previewUrl?: string;
  /** The original file name (for the LLM-visible header + dedup). */
  name?: string;
  /** The attachment kind (for the LLM-visible header). */
  kind?: AttachmentKind;
  /** The original file path (for the LLM-visible header + reinject). */
  path?: string;
}
const attachmentStore = new Map<string, StoredAttachment>();

/**
 * Phase 4 (Subtask 5): everything currently in the conversation context
 * (attachments folded into sent messages + screenshots). The context panel
 * queries this (renders thumbnails from `previewUrl`; marks
 * items `unloaded`).
 */
const contextItems: ContextItem[] = [];
let contextCounter = 0;

/**
 * the ORIGINAL parts of every context item, captured at record time
 * (a shallow copy of the parts array — the part objects themselves are
 * immutable, so a copy of the array is enough). Kept so `reload_attachment`
 * can restore the real content even if the overflow strategy (evict-images)
 * has since replaced the parts in the message with a placeholder. Keyed by
 * context-item id. In-memory (the parts are data URLs already in the message
 * history; on restart the in-memory context is gone anyway).
 */
const originalParts = new Map<string, ContentPart[]>();

/** Generate a fresh attachment id. */
export function nextAttachmentId(): string {
  return 'att-' + Date.now().toString(36) + '-' + ++contextCounter;
}

/**
 * Process a file into parts + preview and copy it into durable storage
 * (`Storage.attachmentDir(id)`). Throws on failure (the caller decides how to
 * surface the error). Shared by processAndStore (user-picked/pasted files) and
 * processFileWithParts (tool-loaded files like file_read) so the attachment
 * pipeline (kind handling + durable copy) is not duplicated.
 */
async function processAndCopy(
  filePath: string,
  kind: AttachmentKind,
  id: string,
  sourceLabel?: string
): Promise<{ parts: ContentPart[]; previewUrl?: string; size: number }> {
  const name = path.basename(filePath);
  const stat = await fs.promises.stat(filePath);
  const { parts, previewUrl } = await processFile(filePath, kind, id);
  // copy the original into durable storage so it survives the
  // source being deleted (PDF pages are already in pages/ from processFile).
  try {
    copyAttachmentToStorage(id, filePath, {
      kind,
      name,
      size: stat.size,
      previewUrl,
      addedAt: Date.now(),
      source: sourceLabel ?? filePath,
    });
  } catch (e: any) {
    console.warn(`[attachments] could not copy ${name} into storage: ${e?.message ?? e}`);
  }
  return { parts, previewUrl, size: stat.size };
}

/**
 * Process a file into parts + preview, copy it into durable storage
 * (`Storage.attachmentDir(id)`), and store it in the attachment store.
 * Returns the AttachmentInfo (with `error` set on failure).
 */
async function processAndStore(
  filePath: string,
  kind: AttachmentKind,
  id: string,
  sourceLabel?: string
): Promise<AttachmentInfo> {
  const name = path.basename(filePath);
  try {
    const { parts, previewUrl, size } = await processAndCopy(filePath, kind, id, sourceLabel);
    attachmentStore.set(id, { parts, previewUrl, name, kind, path: filePath });
    return { id, name, kind, size, previewUrl, path: filePath };
  } catch (e: any) {
    return { id, name, kind, size: 0, error: e?.message ?? String(e) };
  }
}

/**
 * Process a file into parts + preview and copy it into durable storage,
 * WITHOUT adding it to the pending attachment store. Used by tools that load a
 * file directly into the conversation (file_read) rather than through the
 * pick/paste flow. Returns `{ info, parts }` on success or `{ error }` on
 * failure (unsupported type, unreadable file, size limit, etc.).
 */
export async function processFileWithParts(
  filePath: string,
  sourceLabel?: string
): Promise<{ info: AttachmentInfo; parts: ContentPart[] } | { error: string }> {
  const id = nextAttachmentId();
  const name = path.basename(filePath);
  const kind = detectKind(filePath);
  if (!kind) {
    return { error: 'Unsupported file type — only images, PDFs, and text/code files are supported.' };
  }
  try {
    const { parts, previewUrl, size } = await processAndCopy(filePath, kind, id, sourceLabel);
    return { info: { id, name, kind, size, previewUrl }, parts };
  } catch (e: any) {
    return { error: e?.message ?? String(e) };
  }
}

/** Pick + process files (called from the `attachments:pick` IPC handler). */
export async function pickAndProcessFiles(filePaths: string[]): Promise<AttachmentInfo[]> {
  const results: AttachmentInfo[] = [];
  for (const filePath of filePaths) {
    const id = nextAttachmentId();
    const name = path.basename(filePath);
    const kind = detectKind(filePath);
    if (!kind) {
      results.push({ id, name, kind: 'text', size: 0, error: 'Unsupported file type — only images, PDFs, and text/code files are supported.' });
      continue;
    }
    results.push(await processAndStore(filePath, kind, id));
  }
  return results;
}

/**
 * process pasted clipboard content through the same pipeline as a
 * picked file. `payload` is either an image (a data URL, written to a temp
 * file first) or a file (a path, used directly). Returns the AttachmentInfo
 * the renderer adds to the chip list.
 */
export async function processPastedContent(
  payload: { type: 'image'; dataUrl: string; name?: string } | { type: 'file'; path: string }
): Promise<AttachmentInfo> {
  const id = nextAttachmentId();
  if (payload.type === 'image') {
    // Write the data URL to a temp file, then run the image pipeline.
    const ext = extFromDataUrl(payload.dataUrl);
    const tmp = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'assistant-paste-')), 'pasted' + ext);
    try {
      const comma = payload.dataUrl.indexOf(',');
      const b64 = comma === -1 ? payload.dataUrl.slice(5) : payload.dataUrl.slice(comma + 1);
      await fs.promises.writeFile(tmp, Buffer.from(b64, 'base64'));
      const info = await processAndStore(tmp, 'image', id, 'clipboard');
      // Preserve the user-facing name (the temp file name is not meaningful).
      if (payload.name) info.name = payload.name;
      return info;
    } finally {
      try {
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  // payload.type === 'file'
  const filePath = payload.path;
  const kind = detectKind(filePath);
  const name = path.basename(filePath);
  if (!kind) {
    return { id, name, kind: 'text', size: 0, error: 'Unsupported file type — only images, PDFs, and text/code files are supported.' };
  }
  return processAndStore(filePath, kind, id);
}

/**
 * Phase 5 (Subtask 6): the result of folding attachments into a user message.
 * `ranges` maps each successfully consumed ref (in ref order) to the [start,
 * count) range of parts it contributed to `parts`, so the agent can record a
 * context-item → part-location mapping for the context panel's delete button.
 */
export interface ConsumedAttachments {
  parts: ContentPart[];
  ranges: { id: string; start: number; count: number }[];
}

/**
 * Fold the stored parts of the given refs into a user message's ContentPart[]
 * (the text part first, then each attachment's parts). Records each attachment
 * in `contextItems` (with its `previewUrl`) and clears the store
 * entries (they are in history now). Refs with no stored parts (e.g. errored
 * files) are skipped.
 *
 * Item 11: the LLM also gets a short header part listing every attachment's
 * name + path ("Attachments in this message: - name (path: ...)") so the
 * assistant knows what was attached WITHOUT calling list_context. The header
 * is a plain text part inside the user message — the renderer's bubble only
 * renders the user's own text, so it is invisible in the chat UI.
 *
 * Item 11 (dedup): when `opts.isInContext(id)` reports that the attachment's
 * parts are ALREADY in the conversation context (e.g. the user re-attaches a
 * file that was attached earlier), its parts are NOT folded in again — the
 * parts stay in context exactly once. The header still lists it (the LLM sees
 * the name + path), and the store entry is still cleared.
 */
export function consumeAttachments(
  text: string,
  refs: AttachmentRef[],
  opts?: { isInContext?: (id: string) => boolean; chatId?: string }
): ConsumedAttachments {
  const parts: ContentPart[] = [{ type: 'text', text }];
  const ranges: { id: string; start: number; count: number }[] = [];
  const headerLines: string[] = [];
  for (const ref of refs) {
    const stored = attachmentStore.get(ref.id);
    if (!stored) continue; // errored or already consumed
    attachmentStore.delete(ref.id);
    // Item 11: the LLM-visible name + path header (always, even when the
    // parts are already in context and are not re-folded).
    const p = stored.path ?? ref.path;
    headerLines.push('- ' + ref.name + (p ? ' (path: ' + p + ')' : ''));
    if (opts?.isInContext?.(ref.id)) {
      // Already in context — do not duplicate the parts.
      continue;
    }
    const start = parts.length;
    parts.push(...stored.parts);
    ranges.push({ id: ref.id, start, count: stored.parts.length });
    contextItems.push({
      id: ref.id,
      name: ref.name,
      kind: ref.kind,
      addedAt: Date.now(),
      source: 'attachment',
      sizeBytes: partsSizeBytes(stored.parts),
      // the thumbnail for the context panel (image / PDF page-1).
      previewUrl: stored.previewUrl,
      // Item 21: strictly per-chat — the item is scoped to the chat it came from.
      chatId: opts?.chatId,
    });
    // capture the original parts now (before the overflow strategy
    // can replace them) so reload_attachment can restore them.
    setOriginalParts(ref.id, stored.parts);
  }
  if (headerLines.length > 0) {
    parts.push({ type: 'text', text: 'Attachments in this message:\n' + headerLines.join('\n') });
  }
  return { parts, ranges };
}

/** Remove a picked-but-unsent attachment (the chip's ✕ button). */
export function removeAttachment(id: string): void {
  attachmentStore.delete(id);
}

/**
 * peek at a stored attachment's preview data URL WITHOUT consuming it
 * (the agent calls this when emitting `task-start`, before `consumeAttachments`
 * clears the store). Returns undefined when the id is unknown or has no preview
 * (e.g. a text file).
 */
export function peekAttachmentPreview(id: string): string | undefined {
  return attachmentStore.get(id)?.previewUrl;
}

/**
 * Record a screenshot (or other tool image) entering the conversation.
 * Returns the new item's id. `previewUrl` is the image's data URL so
 * the context panel can show a thumbnail.
 */
export function recordContextItem(
  name: string,
  kind: AttachmentKind,
  source: ContextItem['source'],
  sizeBytes?: number,
  previewUrl?: string,
  parts?: ContentPart[],
  chatId?: string
): string {
  const id = 'ctx-' + Date.now().toString(36) + '-' + ++contextCounter;
  contextItems.push({
    id,
    name,
    kind,
    addedAt: Date.now(),
    source,
    sizeBytes,
    previewUrl,
    // Item 21: strictly per-chat.
    chatId,
  });
  // capture the original parts (if provided) so reload_attachment can
  // restore them later.
  if (parts && parts.length > 0) setOriginalParts(id, parts);
  return id;
}

/**
 * Items currently in the conversation context (for the context panel).
 * Item 21: when `chatId` is given, only that chat's items are returned —
 * the store holds every chat's items, and agents must never see another
 * chat's context. Omitting it returns everything (legacy callers only).
 */
export function listContextItems(chatId?: string): ContextItem[] {
  if (!chatId) return [...contextItems];
  return contextItems.filter((c) => c.chatId === chatId);
}

/**
 * Phase 5 (Subtask 6): remove a context item from the list (the context panel's
 * ✕ button). Returns the removed item (so the caller can build a placeholder and
 * update the agent's history), or null if not found. Item 21: when `chatId` is
 * given, only an item belonging to that chat is removed.
 */
export function removeContextItem(id: string, chatId?: string): ContextItem | null {
  const idx = contextItems.findIndex((c) => c.id === id && (chatId === undefined || c.chatId === chatId));
  if (idx === -1) return null;
  const [item] = contextItems.splice(idx, 1);
  originalParts.delete(id);
  return item;
}

/**
 * look up a context item WITHOUT removing it (the model's
 * unload/reload tools need the item's metadata but keep it in the list, marked
 * `unloaded`). Returns the item or null. Item 21: when `chatId` is given, only
 * an item belonging to that chat matches.
 */
export function getContextItem(id: string, chatId?: string): ContextItem | null {
  return contextItems.find((c) => c.id === id && (chatId === undefined || c.chatId === chatId)) ?? null;
}

/** mark a context item as unloaded/reloaded (for the context panel). */
export function markContextItemUnloaded(id: string, unloaded: boolean): ContextItem | null {
  const item = contextItems.find((c) => c.id === id);
  if (!item) return null;
  item.unloaded = unloaded;
  return item;
}

/**
 * Item 21: delete every context item that belongs to a chat (called from
 * `chat:delete`). Removes the items from the global list and drops their
 * captured original parts, so a deleted chat leaves no contribution in any
 * shared/persisted context structure — other chats' agents can never see it.
 */
export function purgeChatContext(chatId: string): number {
  const doomed = contextItems.filter((c) => c.chatId === chatId);
  for (const item of doomed) {
    const idx = contextItems.findIndex((c) => c.id === item.id);
    if (idx !== -1) contextItems.splice(idx, 1);
    originalParts.delete(item.id);
  }
  return doomed.length;
}
/**
 * capture the original parts of a context item at record time (a
 * shallow copy) so `reload_attachment` can restore them later.
 */
export function setOriginalParts(id: string, parts: ContentPart[]): void {
  originalParts.set(id, [...parts]);
}

/** retrieve the stored original parts of a context item (or undefined). */
export function getOriginalParts(id: string): ContentPart[] | undefined {
  return originalParts.get(id);
}

/**
 * Item 10: look up a PENDING (not yet sent) attachment in the store by id.
 * Returns the stored parts + metadata, or null when the id is unknown.
 */
export function getStoredAttachment(
  id: string
): { parts: ContentPart[]; previewUrl?: string; name?: string; kind?: AttachmentKind; path?: string } | null {
  const stored = attachmentStore.get(id);
  if (!stored) return null;
  return { parts: stored.parts, previewUrl: stored.previewUrl, name: stored.name, kind: stored.kind, path: stored.path };
}

/**
 * Item 11: find a pending (not yet sent) attachment by file path (for dedup).
 * Returns the stored metadata, or null when no pending attachment matches.
 */
export function findPendingAttachmentByPath(
  filePath: string
): { id: string; name?: string; kind?: AttachmentKind; previewUrl?: string } | null {
  for (const [id, stored] of attachmentStore) {
    if (stored.path === filePath) {
      return { id, name: stored.name, kind: stored.kind, previewUrl: stored.previewUrl };
    }
  }
  return null;
}

/**
 * Item 11: process a file with a specific id (for re-attaching an existing
 * attachment). The file is processed through the normal pipeline and stored
 * in the pending attachment store under the given id.
 */
export async function processFileWithId(
  filePath: string,
  id: string,
  sourceLabel?: string
): Promise<AttachmentInfo> {
  const name = path.basename(filePath);
  const kind = detectKind(filePath);
  if (!kind) {
    return { id, name, kind: 'text', size: 0, error: 'Unsupported file type — only images, PDFs, and text/code files are supported.', path: filePath };
  }
  return processAndStore(filePath, kind, id, sourceLabel);
}

/**
 * Item 10: re-inject an attachment's parts into the conversation context when
 * the user references it with `@name` but it is no longer in context
 * (unloaded, evicted, or from a previous chat session).
 *
 * Resolution order for the parts:
 *  1. `originalParts` (in-memory — the parts captured when the attachment
 *     first entered context this session).
 *  2. The durable copy under `attachments/<id>/original<ext>` (survives
 *     restarts) — re-processed through the same pipeline (processFile).
 *  3. The original file path (when the source file still exists).
 *
 * Records (or updates) a context item under the ATTACHMENT id so the context
 * panel, unload/reload, and dedup all work with the same id. Returns the
 * re-injected parts (so the caller can append them to the current user
 * message), or null when the parts could not be recovered.
 */
export async function reinjectAttachmentParts(
  id: string,
  name: string,
  kind: AttachmentKind,
  refPath?: string,
  chatId?: string
): Promise<ContentPart[] | null> {
  // 1. In-memory original parts (fast path — same session).
  const original = getOriginalParts(id);
  if (original && original.length > 0) {
    upsertContextItem(id, name, kind, original, undefined, chatId);
    return original;
  }
  // 2. Durable copy: attachments/<id>/original<ext>.
  const dir = Storage.attachmentDir(id);
  const candidates: string[] = [];
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith('original')) candidates.push(path.join(dir, entry));
    }
  } catch {
    /* no durable dir */
  }
  // 3. The original file path (last resort).
  if (refPath) candidates.push(refPath);
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const { parts, previewUrl } = await processFile(candidate, kind, id);
      upsertContextItem(id, name, kind, parts, previewUrl, chatId);
      return parts;
    } catch (e: any) {
      console.warn(`[attachments] reinject of ${name} from ${candidate} failed: ${e?.message ?? e}`);
    }
  }
  return null;
}

/**
 * Item 10: record a context item under the given id, or update the existing
 * item's metadata when it is already present (a re-injected attachment keeps
 * its original id so unload/reload/dedup stay consistent).
 */
function upsertContextItem(
  id: string,
  name: string,
  kind: AttachmentKind,
  parts: ContentPart[],
  previewUrl?: string,
  chatId?: string
): void {
  const existing = contextItems.find((c) => c.id === id);
  if (existing) {
    existing.name = name;
    existing.kind = kind;
    existing.unloaded = false;
    existing.sizeBytes = partsSizeBytes(parts);
    if (previewUrl) existing.previewUrl = previewUrl;
    // Item 21: keep the item scoped to its chat (re-injection after a
    // restart has no prior record, so stamp it here).
    if (chatId) existing.chatId = chatId;
  } else {
    contextItems.push({
      id,
      name,
      kind,
      addedAt: Date.now(),
      source: 'attachment',
      sizeBytes: partsSizeBytes(parts),
      previewUrl,
      chatId,
    });
  }
  setOriginalParts(id, parts);
}

/** Estimated byte size of a set of parts (images from the data URL, text from length). */
function partsSizeBytes(parts: ContentPart[]): number {
  let total = 0;
  for (const p of parts) {
    if (p.type === 'image_url') total += estimateImageBytes(p);
    else total += (p.text ?? '').length;
  }
  return total;
}
