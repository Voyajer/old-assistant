import { Tool } from '../../shared/types';

/**
 * M1 demo tool: returns the current time. Proves the agent loop, tool
 * registry, and streaming work end-to-end before real tools land in M2+.
 */
export const timeTool: Tool = {
  name: 'get_time',
  description: 'Returns the current date and time on the system.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  approval: 'none',
  async execute() {
    return { content: new Date().toISOString() };
  },
};
