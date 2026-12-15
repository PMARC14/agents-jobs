import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { JobError } from '../jobs/errors.js';

/** A failed tool call as an `isError` result; a JobError adds its `reason` and JSON-RPC `code`. */
export function toolErrorResult(toolName: string, error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text', text: `Error executing ${toolName}: ${message}` }],
    isError: true,
    structuredContent: {
      error: {
        code: error instanceof JobError ? error.code : -32603,
        ...(error instanceof JobError ? { reason: error.reason } : {}),
        message: `tools/call ${toolName}: ${message}`,
        step: toolName,
      },
    },
  };
}

/** For task-augmented calls, which fail as JSON-RPC errors: a JobError keeps its code, with `reason` in `data`. */
export function toMcpError(error: unknown): unknown {
  return error instanceof JobError
    ? new McpError(error.code, error.message, { reason: error.reason })
    : error;
}
