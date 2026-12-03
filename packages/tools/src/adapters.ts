import type { z } from 'zod';
import { formatToolError } from './errors.js';
import type { VfsToolDefinition } from './toolset.js';

export interface VercelAiToolShape {
  description: string;
  /** Compatible with Vercel AI SDK v4 (`parameters`) and v5 (`inputSchema`). */
  parameters: z.ZodType;
  inputSchema: z.ZodType;
  execute: (
    args: unknown,
    options?: { abortSignal?: AbortSignal },
  ) => Promise<Record<string, unknown>>;
}

/**
 * Adapt an AgentVFS toolset to Vercel AI SDK (`generateText` / `streamText` `tools` map).
 */
export function toVercelAiTools(
  toolset: readonly VfsToolDefinition[],
): Record<string, VercelAiToolShape> {
  const out: Record<string, VercelAiToolShape> = {};
  for (const tool of toolset) {
    out[tool.name] = {
      description: tool.description,
      parameters: tool.inputSchema,
      inputSchema: tool.inputSchema,
      execute: (args, opts) => tool.execute(args, { signal: opts?.abortSignal }),
    };
  }
  return out;
}

export interface MastraToolShape {
  id: string;
  description: string;
  inputSchema: z.ZodType;
  execute: (
    input: unknown,
    context?: { abortSignal?: AbortSignal },
  ) => Promise<Record<string, unknown>>;
}

/**
 * Adapt an AgentVFS toolset to Mastra tool definitions (`id`, `description`, `inputSchema`, `execute`).
 * Handles both direct input calls and Mastra `{ context }` wrapper payloads.
 */
export function toMastraTools(toolset: readonly VfsToolDefinition[]): MastraToolShape[] {
  return toolset.map((tool) => ({
    id: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    execute: (payload, extra) => {
      const args =
        payload &&
        typeof payload === 'object' &&
        'context' in payload &&
        Object.keys(payload as Record<string, unknown>).every((k) =>
          ['context', 'runtimeContext', 'abortSignal', 'mastra'].includes(k),
        )
          ? (payload as { context: unknown }).context
          : payload;
      return tool.execute(args, { signal: extra?.abortSignal });
    },
  }));
}

export interface PiToolShape {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    details: Record<string, unknown>;
  }>;
}

/**
 * Adapt an AgentVFS toolset to Pi Coding Agent / EvoCrew tool shape.
 */
export function toPiTools(toolset: readonly VfsToolDefinition[]): PiToolShape[] {
  return toolset.map((tool) => ({
    name: tool.name,
    label: `VFS ${tool.name}`,
    description: tool.description,
    parameters: tool.jsonSchema,
    execute: async (_toolCallId, params, signal) => {
      const result = await tool.execute(params, { signal });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  }));
}

export interface OpenAiFunctionToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * Export standard OpenAI Function Calling tool schemas.
 */
export function toOpenAiToolDefinitions(
  toolset: readonly VfsToolDefinition[],
): OpenAiFunctionToolDefinition[] {
  return toolset.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.jsonSchema,
    },
  }));
}

/**
 * Dispatch an OpenAI / custom agent-loop tool call by name and raw arguments (object or JSON string).
 */
export async function dispatchToolCall(
  toolset: readonly VfsToolDefinition[],
  name: string,
  rawArguments: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const tool = toolset.find((item) => item.name === name);
  if (!tool) {
    return formatToolError(new Error(`Unknown VFS tool: "${name}".`)) as unknown as Record<
      string,
      unknown
    >;
  }
  let parsedArgs = rawArguments;
  if (typeof rawArguments === 'string') {
    try {
      parsedArgs = rawArguments.trim() ? JSON.parse(rawArguments) : {};
    } catch (error) {
      return formatToolError(
        new Error(`Invalid JSON arguments for ${name}: ${(error as Error).message}`),
      ) as unknown as Record<string, unknown>;
    }
  }
  return tool.execute(parsedArgs, { signal });
}
