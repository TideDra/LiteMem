import { formatSkillAssetsPlaceholder } from "../../src/config.ts";
import { LiteMemClientError, type LiteMemClient } from "./client.ts";
import type { SessionSearchParams, SessionSearchResponse } from "./session-search.ts";
import {
  LITEMEM_TOOL_NAMES,
  REMINDER_DECISION_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  type AdapterRole,
  type CreateParams,
  type DeleteParams,
  type DshContentBlock,
  type DshToolDefinition,
  type DshToolRunContext,
  type DshToolSchema,
  type MemoryRecord,
  type SearchParams,
  type SearchResponse,
  type UpdateParams,
  type WriteExtractionSummary,
} from "./types.ts";

export interface ToolAccessDecision {
  allowed: boolean;
  reason?: string;
}

const LITEMEM_TOOL_NAME_SET = new Set<string>([
  ...LITEMEM_TOOL_NAMES,
  SESSION_SEARCH_TOOL_NAME,
  REMINDER_DECISION_TOOL_NAME,
]);

/**
 * Strict 3-Role Single-Writer Tool Gate per DESIGN.md §4.1:
 * - `main`: allows `memory_search` + `memory_get` + `session_search` + `trigger_memory_update` + all host dev tools;
 *   HARD-DENIES `memory_create`, `memory_update`, `memory_delete` and guides Main Agent
 *   to invoke `trigger_memory_update`.
 * - `fork_read_watcher`: allows ONLY `memory_search` and `memory_get`; HARD-DENIES `session_search`,
 *   all write tools, `trigger_memory_update`, and every host dev tool.
 * - `fork_write_extractor`: allows ONLY `memory_search`, `memory_get`, `memory_create`,
 *   `memory_update`, `memory_delete`; HARD-DENIES `session_search`, `trigger_memory_update`, and every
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
    if (toolName === REMINDER_DECISION_TOOL_NAME) {
      return {
        allowed: false,
        reason:
          `LiteMem Reminder policy: Main Agent cannot call '${toolName}' directly. ` +
          `It is reserved for the internal pre-reply memory review fork.`,
      };
    }
    return { allowed: true };
  }

  if (role === "fork_read_watcher") {
    if (toolName === "memory_search" || toolName === "memory_get") {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason:
        `Read-only Fork Read Watcher policy: tool '${toolName}' is forbidden. ` +
        `Only 'memory_search' and 'memory_get' are permitted; finish by returning JSON {"selected_ids":[...]}.`,
    };
  }

  // role === "fork_write_extractor"
  if (
    toolName === "memory_search" ||
    toolName === "memory_get" ||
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
        `Use memory_search, memory_get, memory_create, memory_update, or memory_delete directly.`,
    };
  }
  return {
    allowed: false,
    reason:
      `Fork Write Extractor policy: host tool '${toolName}' is forbidden. ` +
      `Only memory_search, memory_get, memory_create, memory_update, and memory_delete are permitted.`,
  };
}

export function isLiteMemToolName(name: string): boolean {
  return LITEMEM_TOOL_NAME_SET.has(name);
}

/**
 * Build compact unified LiteMem tool schemas parameterized by the resolved `skillAssetsDir`,
 * registered identically across Main Agent and all Forks so they share 100% byte-identical `tools[]`.
 */
export function buildUnifiedToolSchemas(skillAssetsDir?: string): readonly DshToolSchema[] {
  const assetsPlaceholder = formatSkillAssetsPlaceholder(skillAssetsDir);
  return Object.freeze([
  {
    name: "memory_search",
    description:
      "Search memories (hybrid BM25+vector). Returns content_mode ('full'|'summary'); call memory_get(id) for summary skills.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        queries: { type: "array", items: { type: "string" }, description: "Batch queries." },
        scope: { type: "string", description: "Scope ('global' or 'repo:<canonical>')." },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
        },
        exclude_ids: { type: "array", items: { type: "string" } },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        include_other_scopes: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_get",
    description:
      "Fetch full untruncated memory by ID (use for summary skills or title_map IDs before reading/updating).",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Memory ID." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "trigger_memory_update",
    description:
      `Request background Write Extractor to persist/update durable preferences, experiences, facts, or skills. When creating durable helper scripts/templates for cross-repo global skill memories, save them under ${assetsPlaceholder} (keep repo-specific scripts inside that repo; never rely on /tmp), then call trigger_memory_update().`,
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "memory_create",
    description:
      "Create a memory (Write Extractor only; Main must use trigger_memory_update).",
    parameters: {
      type: "object",
      required: ["kind", "title", "content"],
      properties: {
        kind: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
        scope: { type: "string" },
        title: { type: "string" },
        applies_when: { type: "string" },
        content: {
          type: "string",
          description:
            `Body text (for skill: full markdown SOP citing durable absolute script paths—repo path or ${assetsPlaceholder} for global helpers; never /tmp).`,
        },
        keywords: { type: "string" },
        origin: { type: "string", enum: ["user", "agent"] },
        pinned: {
          type: "boolean",
          description:
            "Default false. Set true ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines (keep scenario-specific global preferences false); for skill, true pins 1-line title only.",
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
      "Update a memory and optionally supersede duplicates via replaces[] (Write Extractor only).",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
        scope: { type: "string" },
        title: { type: "string" },
        applies_when: { type: "string" },
        content: {
          type: "string",
          description:
            `Body text (for skill: full markdown SOP citing durable absolute script paths—repo path or ${assetsPlaceholder} for global helpers; never /tmp).`,
        },
        keywords: { type: "string" },
        origin: { type: "string", enum: ["user", "agent"] },
        pinned: {
          type: "boolean",
          description:
            "Default false. Set true ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines (keep scenario-specific global preferences false); for skill, true pins 1-line title only.",
        },
        reason: { type: "string" },
        replaces: { type: "array", items: { type: "string" } },
        expected_updated_at: {
          type: "number",
          description:
            "CAS updated_at from memory_search/memory_get; returns CONFLICT with current on concurrent edit.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_delete",
    description:
      "Soft-delete an obsolete memory (Write Extractor only).",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
        reason: { type: "string" },
        expected_updated_at: {
          type: "number",
          description:
            "CAS updated_at from memory_search/memory_get; returns CONFLICT with current on concurrent edit.",
        },
      },
      additionalProperties: false,
    },
  },
  ]);
}

/**
 * Build the fixed Shadow Memory Agent tool schemas (excludes `trigger_memory_update`)
 * parameterized by the resolved `skillAssetsDir`.
 */
export function buildShadowToolSchemas(skillAssetsDir?: string): readonly DshToolSchema[] {
  return Object.freeze(
    buildUnifiedToolSchemas(skillAssetsDir).filter(
      (tool) => tool.name !== "trigger_memory_update",
    ),
  );
}

/**
 * Compact unified LiteMem tool schemas registered identically across the
 * entire session so Main Agent and all Forks share 100% byte-identical `tools[]`.
 * (Exported as `UNIFIED_FIVE_TOOL_SCHEMAS` for backward compatibility; now includes `memory_get`.)
 */
export const UNIFIED_FIVE_TOOL_SCHEMAS: readonly DshToolSchema[] = buildUnifiedToolSchemas();

export const REMINDER_DECISION_TOOL_SCHEMA: DshToolSchema = Object.freeze({
  name: REMINDER_DECISION_TOOL_NAME,
  description:
    "Submit a pre-reply memory review decision (LiteMem Reminder only; Main Agent must not call this). " +
    "Pass with a null hint, or continue with a short correction.",
  parameters: {
    type: "object",
    properties: {
      decision: { type: "string", enum: ["pass", "continue"] },
      hint: { type: ["string", "null"] },
    },
    required: ["decision", "hint"],
    additionalProperties: false,
  },
});

/**
 * Compact schema for the read-only `session_search` tool (4 calling shapes inferred from args).
 * Registered on `ctx.tools` for Main/Subagent/Read-only sessions and explicitly excluded from
 * `SHADOW_FOUR_TOOL_SCHEMAS` and denied in Fork Read Watcher / Write Extractor roles.
 */
export const SESSION_SEARCH_TOOL_SCHEMA: DshToolSchema = {
  name: SESSION_SEARCH_TOOL_NAME,
  description:
    "Search, scroll, read, or browse past DSH session transcripts (read-only local hybrid BM25 + semantic cache). " +
    "Shapes inferred from args: query -> Discovery; session_id + around_seq/around_message_id -> Scroll; " +
    "session_id -> Read; neither -> Browse recent sessions.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Hybrid BM25 + semantic search query (Discovery shape)." },
      session_id: {
        type: "string",
        description: "Target session ID (Read/Scroll, or scope Discovery to one session).",
      },
      around_seq: {
        type: "integer",
        minimum: 0,
        description: "Anchor message seq for Scroll shape.",
      },
      around_message_id: {
        type: "integer",
        minimum: 1,
        description: "Anchor message id for Scroll shape.",
      },
      window: {
        type: "integer",
        minimum: 0,
        maximum: 20,
        description: "Neighbor message radius (Discovery default 4, Scroll default 5).",
      },
      workspace: { type: "string", description: "Filter sessions by cwd path/substring." },
      role: {
        type: "string",
        enum: ["user", "assistant", "tool"],
        description: "Filter messages by role.",
      },
      since: {
        type: "string",
        description: "Lower time bound (ISO date, YYYY-MM-DD, or epoch ms).",
      },
      until: {
        type: "string",
        description: "Upper time bound (ISO date, YYYY-MM-DD, or epoch ms).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 30,
        description: "Max sessions (Discovery default 3 max 8; Browse default 10 max 30).",
      },
      detail: {
        type: "string",
        enum: ["auto", "full", "compact"],
        description: "Discovery detail level (default 'auto': top-1 full, rest compact).",
      },
      max_tokens: {
        type: "integer",
        minimum: 200,
        maximum: 16000,
        description: "Response token budget (default 3500).",
      },
      include_current: {
        type: "boolean",
        description: "Include caller's own live session (default false).",
      },
      include_subagents: {
        type: "boolean",
        description: "Include subagent sessions (default false; auto-enabled on explicit session_id).",
      },
    },
    additionalProperties: false,
  },
};

export interface MainToolHandlers {
  client: LiteMemClient;
  skillAssetsDir?: string;
  resolveScope: (exec: DshToolRunContext) => string;
  onTriggerMemoryUpdate: (
    exec: DshToolRunContext,
  ) => Promise<WriteExtractionSummary>;
  onMemorySearchResult?: (
    exec: DshToolRunContext,
    params: SearchParams,
    result: SearchResponse,
  ) => void;
  onMemoryGetResult?: (
    exec: DshToolRunContext,
    id: string,
    memory: MemoryRecord,
  ) => void;
  onSessionSearch?: (
    params: SessionSearchParams,
    exec: DshToolRunContext,
  ) => Promise<SessionSearchResponse>;
  enableReminder?: boolean;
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
  const schemas =
    handlers.skillAssetsDir !== undefined
      ? buildUnifiedToolSchemas(handlers.skillAssetsDir)
      : UNIFIED_FIVE_TOOL_SCHEMAS;
  const byName = new Map(schemas.map((s) => [s.name, s]));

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

  const memoryGetTool: DshToolDefinition = {
    ...schemaOf("memory_get"),
    environment: "independent",
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
    async execute(args: unknown, exec: DshToolRunContext): Promise<unknown> {
      const obj =
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
      if (id.length === 0) {
        throw new Error('Field "id" must be a non-empty string');
      }
      try {
        const res = await handlers.client.getMemory(id, { signal: exec.signal, trackHit: true });
        if (res?.memory) {
          if (res.memory.status !== "active") {
            return {
              found: false,
              status: res.memory.status,
              ...(res.memory.superseded_by ? { superseded_by: res.memory.superseded_by } : {}),
              memory: null,
            };
          }
          try {
            handlers.onMemoryGetResult?.(exec, id, res.memory);
          } catch {
            // Activity tracking must never disrupt tool execution.
          }
          return { found: true, memory: res.memory };
        }
        return { found: false, memory: null };
      } catch (err) {
        if (
          err instanceof LiteMemClientError &&
          (err.code === "NOT_FOUND" || err.statusCode === 404)
        ) {
          return { found: false, memory: null };
        }
        throw err;
      }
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

  const tools: DshToolDefinition[] = [
    memorySearchTool,
    memoryGetTool,
    triggerUpdateTool,
    makeMainDeniedWriteTool("memory_create"),
    makeMainDeniedWriteTool("memory_update"),
    makeMainDeniedWriteTool("memory_delete"),
  ];

  if (handlers.onSessionSearch) {
    const onSessionSearch = handlers.onSessionSearch;
    const sessionSearchTool: DshToolDefinition = {
      ...SESSION_SEARCH_TOOL_SCHEMA,
      environment: "independent",
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
      async execute(args: unknown, exec: DshToolRunContext): Promise<unknown> {
        const obj =
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as SessionSearchParams)
            : {};
        return onSessionSearch(obj, exec);
      },
    };
    tools.push(sessionSearchTool);
  }

  if (handlers.enableReminder) {
    const reminderDecisionTool: DshToolDefinition = {
      ...REMINDER_DECISION_TOOL_SCHEMA,
      environment: "independent",
      timeoutMs: 5_000,
      isConcurrencySafe: () => false,
      output: { schema: GENERIC_OBJECT_OUTPUT_SCHEMA, render: jsonTextRender },
      async execute(): Promise<unknown> {
        const decision = evaluateToolAccess("main", REMINDER_DECISION_TOOL_NAME);
        throw new Error(
          decision.reason ?? `Direct call to ${REMINDER_DECISION_TOOL_NAME} is forbidden for Main Agent.`,
        );
      },
    };
    tools.push(reminderDecisionTool);
  }

  return tools;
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

      case "memory_get": {
        const id = typeof obj["id"] === "string" ? obj["id"].trim() : "";
        if (id.length === 0) {
          return {
            ok: false,
            error: 'Field "id" must be a non-empty string',
            errorCode: "INVALID_FIELD",
            statusCode: 400,
          };
        }
        try {
          const res = await params.client.getMemory(id, reqOpts);
          if (!res?.memory) {
            return { ok: true, value: { found: false, memory: null } };
          }
          if (res.memory.status !== "active") {
            return {
              ok: true,
              value: {
                found: false,
                status: res.memory.status,
                ...(res.memory.superseded_by ? { superseded_by: res.memory.superseded_by } : {}),
                memory: null,
              },
            };
          }
          return { ok: true, value: { found: true, memory: res.memory } };
        } catch (err) {
          if (
            err instanceof LiteMemClientError &&
            (err.code === "NOT_FOUND" || err.statusCode === 404)
          ) {
            return { ok: true, value: { found: false, memory: null } };
          }
          throw err;
        }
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
