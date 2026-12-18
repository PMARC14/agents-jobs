import { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'; // Each tool definition includes its metadata, schema, prompt, and execution logic in one place.

import { ToolArguments } from './types.js';
import { type ZodType, ZodError, toJSONSchema } from 'zod';
import { JobError } from '../jobs/errors.js';

export interface StructuredToolResult {
  text: string;
  structuredContent: Record<string, unknown>;
}

export type ToolExecuteResult = string | StructuredToolResult;

export interface UnifiedTool {
  name: string;
  title?: string;
  description: string;
  zodSchema: ZodType<ToolArguments>;
  /** Checks and completes raw arguments (for example a launch preset) before the schema parses them. */
  prepareArgs?(args: unknown): unknown;
  annotations?: ToolAnnotations;
  execution?: { taskSupport: 'optional' | 'required' | 'forbidden' };
  outputSchema?: {
    type: 'object';
    properties?: Record<string, object>;
    required?: string[];
  };

  execute: (
    args: ToolArguments,
    onProgress?: (newOutput: string) => void,
    signal?: AbortSignal,
    /** The request's `_meta`, for tools that report on the requesting client. */
    meta?: Record<string, unknown>
  ) => Promise<ToolExecuteResult>;
  category?: 'simple' | 'utility' | 'codex';
}

export const toolRegistry: UnifiedTool[] = [];

export function toolExists(toolName: string): boolean {
  return toolRegistry.some(t => t.name === toolName);
}

export function getToolDefinitions(): Tool[] {
  // get Tool definitions from registry
  return toolRegistry.map(tool => {
    const def = toJSONSchema(tool.zodSchema, { target: 'draft-7', io: 'input' });
    const inputSchema: Tool['inputSchema'] = {
      type: 'object',
      properties: (def.properties || {}) as Tool['inputSchema']['properties'],
      required: def.required || [],
    };

    const toolDef: any = {
      name: tool.name,
      description: tool.description,
      inputSchema,
    };
    if (tool.title) toolDef.title = tool.title;
    if (tool.annotations || tool.title)
      toolDef.annotations = { ...tool.annotations, ...(tool.title ? { title: tool.title } : {}) };
    if (tool.execution) toolDef.execution = tool.execution;
    if (tool.outputSchema) toolDef.outputSchema = tool.outputSchema;
    return toolDef;
  });
}

export async function executeTool(
  toolName: string,
  args: ToolArguments,
  onProgress?: (newOutput: string) => void,
  signal?: AbortSignal,
  meta?: Record<string, unknown>
): Promise<ToolExecuteResult> {
  const tool = toolRegistry.find(t => t.name === toolName);
  if (!tool) {
    throw new JobError('unknown_tool', `Unknown tool: ${toolName}`);
  }
  try {
    const validatedArgs = tool.zodSchema.parse(tool.prepareArgs ? tool.prepareArgs(args) : args);
    return tool.execute(validatedArgs, onProgress, signal, meta);
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = error.issues
        .map(issue => `${issue.path.join('.')}: ${issue.message}`)
        .join(', ');
      throw new JobError('invalid_arguments', `Invalid arguments for ${toolName}: ${issues}`);
    }
    throw error;
  }
}
