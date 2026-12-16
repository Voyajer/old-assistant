import { Tool, ToolContext } from '../../shared/types';
import { listContextItems } from '../attachments';

// Item 21: context items are strictly per-chat. list_context is a factory so
// each chat's registry gets an instance bound to THAT chat's id (dynamic —
// it resolves the current chat at execute time, so a start_new_chat rotation
// re-scopes automatically). The old stateless singleton listed every chat's
// items into every agent's context (the item-21 leak).
export interface ListContextToolsDeps {
  /** The chat id this tool instance is bound to. */
  getChatId: () => string | null;
}

/**
 * model-controlled context-management tools.
 *
 * These let the model individually unload/reload attachments from the LLM
 * context (for efficiency) and list what is currently in context. They are
 * NOT approval-gated (they only affect the model's own context, not the
 * system) — but each unload/reload posts a `context-notification` UIEvent so
 * the user sees a transient chip in the chat.
 *
 * The actual part-swapping is done by the agent (via `ctx.contextTools`),
 * which owns the `contextItemParts` mapping and the message history. These
 * tools are thin wrappers that call into it and return a human-readable
 * result for the model.
 */

/** A short, model-friendly summary of a context item. */
function summarizeItem(item: {
  id: string;
  name: string;
  kind: string;
  source: string;
  sizeBytes?: number;
  unloaded?: boolean;
}): string {
  const size = item.sizeBytes ? ` (${Math.round(item.sizeBytes / 1024)} KB)` : '';
  const state = item.unloaded ? ' [UNLOADED]' : '';
  return `- ${item.id}: ${item.name} [${item.kind}, ${item.source}]${size}${state}`;
}

export function createListContextTools(deps: ListContextToolsDeps): { listContextTool: Tool } {
  const listContextTool: Tool = {
    name: 'list_context',
    description:
      'Lists the items currently in the conversation context (attachments, screenshots, and tool images), with their ids, kinds, sizes, and whether each is loaded or unloaded. Use this to find the id of an item to unload or reload.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'none',
    async execute(): Promise<{ content: string }> {
      // Item 21: only THIS chat's items (the global store holds every chat's).
      const items = listContextItems(deps.getChatId() ?? undefined);
    if (items.length === 0) {
      return { content: 'The context is empty (no attachments or images have been added).' };
    }
      const lines = items.map(summarizeItem);
      return {
        content:
          `Items in context (${items.length}):\n` +
          lines.join('\n') +
          '\n\nUse unload_attachment(id) to free an item from the LLM context, or reload_attachment(id) to restore an unloaded one.',
      };
    },
  };
  return { listContextTool };
}

export const unloadAttachmentTool: Tool = {
  name: 'unload_attachment',
  description:
    'Unloads a context item (an attachment, screenshot, or tool image) from the LLM context to free space. The item is replaced by a short placeholder; its content is kept and can be restored later with reload_attachment. Use this when an earlier image/file is no longer needed for the current task.',
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'The context-item id to unload (see list_context).',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  approval: 'none',
  async execute(input: { id?: string }, ctx: ToolContext): Promise<{ content: string; isError?: boolean }> {
    const id = input?.id;
    if (!id || typeof id !== 'string') {
      return { content: 'Missing required argument: id (the context-item id to unload).', isError: true };
    }
    if (!ctx.contextTools) {
      return { content: 'Context management is not available in this context.', isError: true };
    }
    return { content: ctx.contextTools.unloadAttachment(id) };
  },
};

export const reloadAttachmentTool: Tool = {
  name: 'reload_attachment',
  description:
    'Reloads a previously unloaded context item back into the LLM context, restoring its full content. Use this when you need to look at an image/file you unloaded earlier.',
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'The context-item id to reload (see list_context).',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  approval: 'none',
  async execute(input: { id?: string }, ctx: ToolContext): Promise<{ content: string; isError?: boolean }> {
    const id = input?.id;
    if (!id || typeof id !== 'string') {
      return { content: 'Missing required argument: id (the context-item id to reload).', isError: true };
    }
    if (!ctx.contextTools) {
      return { content: 'Context management is not available in this context.', isError: true };
    }
    return { content: ctx.contextTools.reloadAttachment(id) };
  },
};
