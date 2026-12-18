import { LiteMemClientError, type LiteMemClient } from "./client.ts";
import {
  LITEMEM_TOOL_NAMES,
  type AdapterRole,
  type CreateParams,
  type DeleteParams,
  type DshContentBlock,
  type DshToolDefinition,
  type DshToolRunContext,
  type DshToolSchema,
  type SearchParams,
  type SearchResponse,
  type UpdateParams,
  type WriteExtractionSummary,
} from "./types.ts";

export interface ToolAccessDecision {
  allowed: boolean;
  reason?: string;
}

const LITEMEM_TOOL_NAME_SET = new Set<string>(LITEMEM_TOOL_NAMES);

/**
 * Strict 3-Role Single-Writer Tool Gate per DESIGN.md §4.1:
 * - `main`: allows `memory_search` + `trigger_memory_update` + all host dev tools;
 *   HARD-DENIES `memory_create`, `memory_update`, `memory_delete` and guides Main Agent
 *   to invoke `trigger_memory_update`.
 * - `fork_read_watcher`: allows ONLY `memory_search`; HARD-DENIES all write tools,
 *   `trigger_memory_update`, and every host dev tool.
 * - `fork_write_extractor`: allows ONLY `memory_search`, `memory_create`,
 *   `memory_update`, `memory_delete`; HARD-DENIES `trigger_memory_update` and every
 *   host dev tool.
 */
export function evaluateToolAccess(role: AdapterRole, toolName: string): ToolAccessDecision {
  if (role === "main") {
    if (
      toolName === "memory_create" ||
      toolName === "memory_update" ||
      toolName === "memory_delete"
    ) {
      return {
        allowed: false,
        reason:
          `Single-writer policy: Main Agent cannot call '${toolName}' directly. ` +
          `Call 'trigger_memory_update()' so the dedicated Fork Write Extractor deduplicates and persists the memory safely.`,
      };
    }
    return { allowed: true };
  }

  if (role === "fork_read_watcher") {
    if (toolName === "memory_search") {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        `Read-only Fork Read Watcher policy: tool '${toolName}' is forbidden. ` +
        `Only 'memory_search' is permitted; finish by returning JSON {"selected_ids":[...]}.`,
    };
  }

  // role === "fork_write_extractor"
  if (
    toolName === "memory_search" ||
    toolName === "memory_create" ||
    toolName === "memory_update" ||
    toolName === "memory_delete"
  ) {
    return { allowed: true };
  }
  if (toolName === "trigger_memory_update") {
    return {
      allowed: false,
      reason:
        `Fork Write Extractor cannot call 'trigger_memory_update' recursively. ` +
        `Use memory_search, memory_create, memory_update, or memory_delete directly.`,
    };
  }
  return {
    allowed: false,
    reason:
      `Fork Write Extractor policy: host tool '${toolName}' is forbidden. ` +
      `Only memory_search, memory_create, memory_update, and memory_delete are permitted.`,
  };
}

export function isLiteMemToolName(name: string): boolean {
  return LITEMEM_TOOL_NAME_SET.has(name);
}

/**
 * Compact 5-tool schemas (~420 tokens total) registered identically across the
 * entire session so Main Agent and all Forks share 100% byte-identical `tools[]`.
 */
export const UNIFIED_FIVE_TOOL_SCHEMAS: readonly DshToolSchema[] = [
  {
    name: "memory_search",
    description:
      "Search personal memories (hybrid BM25 + vector RRF). Supports single query or queries[].",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        queries: { type: "array", items: { type: "string" }, description: "Batch queries." },
        scope: { type: "string", description: "Target scope ('global' or 'repo:<canonical>')." },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["preference", "experience", "fact"] },
        },
        exclude_ids: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        include_other_scopes: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "trigger_memory_update",
    description:
      "Request the background Fork Write Extractor to persist or update durable user preferences, experiences, or facts from this conversation.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "memory_create",
    description:
      "Create a memory (Fork Write Extractor only; Main Agent must use trigger_memory_update).",
    parameters: {
      type: "object",
      required: ["kind", "title", "content"],
      properties: {
        kind: { type: "string", enum: ["preference", "experience", "fact"] },
        scope: { type: "string" },
        title: { type: "string" },
        applies_when: { type: "string" },
        content: { type: "string" },
        keywords: { type: "string" },
        origin: { type: "string", enum: ["user", "agent"] },
        pinned: {
          type: "boolean",
          description:
            "Default false (omit or set false for ordinary memories). Set true ONLY for strong user preferences or explicit must-follow requirements/redlines.",
        },
        reason: { type: "string" },
        force: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_update",
    description:
      "Update a memory and optionally supersede duplicates via replaces[] (Fork Write Extractor only).",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["preference", "experience", "fact"] },
        scope: { type: "string" },
        title: { type: "string" },
        applies_when: { type: "string" },
        content: { type: "string" },
        keywords: { type: "string" },
        origin: { type: "string", enum: ["user", "agent"] },
        pinned: {
          type: "boolean",
          description:
            "Default false (omit unless changing). Set true ONLY for strong user preferences or explicit must-follow requirements/redlines.",
        },
        reason: { type: "string" },
        replaces: { type: "array", items: { type: "string" } },
        expected_updated_at: {
          type: "number",
          description:
            "Optimistic concurrency timestamp (updated_at) from memory_search. Returns CONFLICT with latest 'current' record if modified concurrently.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_delete",
    description:
      "Soft-delete an obsolete or incorrect memory (Fork Write Extractor only).",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        reason: { type: "string" },
        expected_updated_at: {
          type: "number",
          description:
            "Optimistic concurrency timestamp (updated_at) from memory_search. Returns CONFLICT with latest 'current' record if modified concurrently.",
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export interface MainToolHandlers {
  client: LiteMemClient;
  resolveScope: (exec: DshToolRunContext) => string;
  onTriggerMemoryUpdate: (
    exec: DshToolRunContext,
  ) => Promise<WriteExtractionSummary>;
  onMemorySearchResult?: (
    exec: DshToolRunContext,
    params: SearchParams,
    result: SearchResponse,
  ) => void;
}

const GENERIC_OBJECT_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: true,
};

function jsonTextRender(_args: unknown, value: unknown): DshContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value) }];
}

/**
 * Build the 5 DSH ToolDefinitions registered globally on `ctx.tools`.
 * Even if a host skips `tools/pre-execute`, the write tools ALSO enforce the
 * Main Agent single-writer refusal directly inside `execute()` as defense-in-depth.
 */
export function buildUnifiedDshTools(handlers: MainToolHandlers): DshToolDefinition[] {
  const byName = new Map(UNIFIED_FIVE_TOOL_SCHEMAS.map((s) => [s.name, s]));

  const schemaOf = (name: string): DshToolSchema => {
    const found = byName.get(name);
    if (!found) throw new Error(`Missing schema for tool ${name}`);
    return found;
  };

  const memorySearchTool: DshToolDefinition = {
    ...schemaOf("memory_search"),
    environment: "independent",
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
    async execute(args: unknown, exec: DshToolRunContext): Promise<unknown> {
      const obj =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      const explicitScope =
        typeof obj["scope"] === "string" && obj["scope"].trim().length > 0
          ? obj["scope"].trim()
          : undefined;
      const scope = explicitScope ?? handlers.resolveScope(exec);
      const includeOtherScopes =
        typeof obj["include_other_scopes"] === "boolean"
          ? obj["include_other_scopes"]
          : !explicitScope && scope === "global"
            ? true
            : undefined;
      const searchParams: SearchParams = {
        ...(obj as unknown as SearchParams),
        scope,
        ...(includeOtherScopes !== undefined ? { include_other_scopes: includeOtherScopes } : {}),
      };
      const result = await handlers.client.search(searchParams, exec.signal);
      try {
        handlers.onMemorySearchResult?.(exec, searchParams, result);
      } catch {
        // Activity tracking must never disrupt tool execution.
      }
      return result;
    },
  };

  const triggerUpdateTool: DshToolDefinition = {
    ...schemaOf("trigger_memory_update"),
    environment: "independent",
    timeoutMs: 90_000,
    isConcurrencySafe: () => false,
    output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
    async execute(_args: unknown, exec: DshToolRunContext): Promise<unknown> {
      if (exec.signal?.aborted) {
        return {
          status: "error",
          reason: "explicit_tool",
          createdIds: [],
          updatedIds: [],
          supersededIds: [],
          deletedIds: [],
          toolCallsExecuted: 0,
          cursorAdvancedTo: 0,
          summary: "Memory update cancelled by caller signal.",
          error: "aborted",
        } satisfies WriteExtractionSummary;
      }
      const raw = await handlers.onTriggerMemoryUpdate(exec);
      // Defense-in-depth: strictly project slim summary fields so detailed mutations
      // or memory content bodies can never leak into the Main Agent's LLM tool output.
      return {
        status: raw.status,
        reason: raw.reason,
        createdIds: [...raw.createdIds],
        updatedIds: [...raw.updatedIds],
        supersededIds: [...raw.supersededIds],
        deletedIds: [...raw.deletedIds],
        toolCallsExecuted: raw.toolCallsExecuted,
        cursorAdvancedTo: raw.cursorAdvancedTo,
        summary: raw.summary,
        ...(raw.error !== undefined ? { error: raw.error } : {}),
      } satisfies WriteExtractionSummary;
    },
  };

  const makeMainDeniedWriteTool = (
    name: "memory_create" | "memory_update" | "memory_delete",
  ): DshToolDefinition => ({
    ...schemaOf(name),
    environment: "independent",
    timeoutMs: 5_000,
    isConcurrencySafe: () => false,
    output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
    async execute(): Promise<unknown> {
      const decision = evaluateToolAccess("main", name);
      throw new Error(decision.reason ?? `Direct call to ${name} is forbidden for Main Agent.`);
    },
  });

  return [
    memorySearchTool,
    triggerUpdateTool,
    makeMainDeniedWriteTool("memory_create"),
    makeMainDeniedWriteTool("memory_update"),
    makeMainDeniedWriteTool("memory_delete"),
  ];
}

/**
 * Direct LiteMem CRUD execution used exclusively by Fork loops AFTER passing
 * `evaluateToolAccess(forkRole, toolName)`.
 */
export async function executeLiteMemForkTool(params: {
  role: "fork_read_watcher" | "fork_write_extractor";
  toolName: string;
  args: unknown;
  client: LiteMemClient;
  defaultScope: string;
  sessionId: string;
  defaultExcludeIds?: readonly string[];
  leaseToken?: string;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: string;
      errorCode?: string;
      statusCode?: number;
      details?: Record<string, unknown>;
    }
> {
  const decision = evaluateToolAccess(params.role, params.toolName);
  if (!decision.allowed) {
    return {
      ok: false,
      error: decision.reason ?? `Tool ${params.toolName} is forbidden.`,
      errorCode: "FORBIDDEN",
    };
  }

  const obj =
    params.args && typeof params.args === "object" && !Array.isArray(params.args)
      ? ({ ...(params.args as Record<string, unknown>) })
      : {};
  const reqOpts = {
    signal: params.signal,
    ...(params.leaseToken ? { leaseToken: params.leaseToken } : {}),
  };

  try {
    switch (params.toolName) {
      case "memory_search": {
        const mergedExclude = new Set<string>(params.defaultExcludeIds ?? []);
        if (Array.isArray(obj["exclude_ids"])) {
          for (const id of obj["exclude_ids"]) {
            if (typeof id === "string" && id.trim().length > 0) mergedExclude.add(id.trim());
          }
        }
        const explicitScope =
          typeof obj["scope"] === "string" && obj["scope"].trim().length > 0
            ? obj["scope"].trim()
            : undefined;
        const resolvedScope = explicitScope ?? params.defaultScope;
        const includeOtherScopes =
          typeof obj["include_other_scopes"] === "boolean"
            ? obj["include_other_scopes"]
            : !explicitScope && resolvedScope === "global"
              ? true
              : undefined;
        const searchParams: SearchParams = {
          ...(obj as unknown as SearchParams),
          scope: resolvedScope,
          ...(includeOtherScopes !== undefined ? { include_other_scopes: includeOtherScopes } : {}),
          ...(mergedExclude.size > 0 ? { exclude_ids: [...mergedExclude] } : {}),
        };
        const value = await params.client.search(searchParams, reqOpts);
        return { ok: true, value };
      }

      case "memory_create": {
        const createParams: CreateParams = {
          ...(obj as unknown as CreateParams),
          scope:
            typeof obj["scope"] === "string" && obj["scope"].trim().length > 0
              ? obj["scope"].trim()
              : params.defaultScope,
          source_session:
            typeof obj["source_session"] === "string" && obj["source_session"].trim().length > 0
              ? obj["source_session"].trim()
              : params.sessionId,
        };
        const value = await params.client.create(createParams, reqOpts);
        return { ok: true, value };
      }

      case "memory_update": {
        const updateParams: UpdateParams = {
          ...(obj as unknown as UpdateParams),
          source_session:
            typeof obj["source_session"] === "string" && obj["source_session"].trim().length > 0
              ? obj["source_session"].trim()
              : params.sessionId,
        };
        const value = await params.client.update(updateParams, reqOpts);
        return { ok: true, value };
      }

      case "memory_delete": {
        const deleteParams: DeleteParams = {
          ...(obj as unknown as DeleteParams),
          source_session:
            typeof obj["source_session"] === "string" && obj["source_session"].trim().length > 0
              ? obj["source_session"].trim()
              : params.sessionId,
        };
        const value = await params.client.delete(deleteParams, reqOpts);
        return { ok: true, value };
      }

      default:
        return {
          ok: false,
          error: `Tool '${params.toolName}' is not permitted in role '${params.role}'.`,
          errorCode: "FORBIDDEN",
        };
    }
  } catch (err) {
    if (err instanceof LiteMemClientError) {
      return {
        ok: false,
        error: err.message,
        errorCode: err.code,
        statusCode: err.statusCode,
        ...(err.details ? { details: err.details } : {}),
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
