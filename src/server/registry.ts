import { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'; // Each tool definition includes its metadata, schema, prompt, and execution logic in one place.

import { ToolArguments } from './types.js';
import { ZodTypeAny, ZodError } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

export interface StructuredToolResult {
  text: string;
  structuredContent: Record<string, unknown>;
}

export type ToolExecuteResult = string | StructuredToolResult;

export interface UnifiedTool {
  name: string;
  title?: string;
  description: string;
  zodSchema: ZodTypeAny;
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
    signal?: AbortSignal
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
    const raw = zodToJsonSchema(tool.zodSchema, tool.name) as any;
    const def = raw.definitions?.[tool.name] ?? raw;
    const inputSchema: Tool['inputSchema'] = {
      type: 'object',
      properties: def.properties || {},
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
  signal?: AbortSignal
): Promise<ToolExecuteResult> {
  const tool = toolRegistry.find(t => t.name === toolName);
  if (!tool) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  try {
    const validatedArgs = tool.zodSchema.parse(args);
    return tool.execute(validatedArgs, onProgress, signal);
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = error.issues
        .map(issue => `${issue.path.join('.')}: ${issue.message}`)
        .join(', ');
      throw new Error(`Invalid arguments for ${toolName}: ${issues}`);
    }
    throw error;
  }
}
