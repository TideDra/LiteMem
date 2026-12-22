import { formatSkillAssetsPlaceholder } from "./config.ts";
import { LiteMemError, type MemoryStore, type WriteFenceOptions } from "./store.ts";
import type {
  CreateParams,
  DeleteParams,
  SearchParams,
  UpdateParams,
} from "./types.ts";

export const LITEMEM_VERSION = "0.1.0-alpha.1";
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

export function isSupportedMcpProtocolVersion(version: string): boolean {
  return SUPPORTED_MCP_PROTOCOL_VERSIONS.has(version);
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function buildMcpToolDefinitions(
  skillAssetsDir?: string,
): readonly McpToolDefinition[] {
  const assetsPlaceholder = formatSkillAssetsPlaceholder(skillAssetsDir);
  return Object.freeze([
  {
    name: "memory_search",
    description:
      "Search active personal memories via hybrid FTS5 BM25 + vector RRF retrieval. Supports single query or batch queries[]. Each result carries explicit content_mode ('full' | 'summary') and truncated flags: preference/experience/fact return full content, while long kind='skill' SOPs (>320 chars) return a compact summary + sections[] — call memory_get(id) to load the full untruncated procedure.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Single search query." },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "Batch search queries merged and deduplicated.",
        },
        scope: {
          type: "string",
          description: "Target scope ('global' or 'repo:<canonical>'). Boosts current repo.",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
          description: "Optional filter by memory kinds.",
        },
        exclude_ids: {
          type: "array",
          items: { type: "string" },
          description: "Memory IDs to exclude from results.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max results to return." },
        include_other_scopes: {
          type: "boolean",
          description:
            "Cross-repo scope override for repo scopes. Default (omitted): global + current repo for all kinds plus soft-penalized cross-repo experience/fact/skill (preferences stay strictly isolated). Pass false for strict global + current repo only; true for all scopes.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_get",
    description:
      "Fetch a single memory by ID with its 100% full untruncated content. Use this after memory_search returns content_mode='summary' for a skill, or whenever you need the complete body of a memory from title_map or search results.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Memory ID to retrieve in full." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_create",
    description:
      "Create a new memory. Performs exact content_hash deduplication and fast Conflict Guard near-duplicate interception unless force=true.",
    inputSchema: {
      type: "object",
      required: ["kind", "title", "content"],
      properties: {
        kind: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
        scope: {
          type: "string",
          description: "Memory scope: 'global' (default) or 'repo:<canonical>'.",
        },
        title: { type: "string", description: "One-line summary title." },
        applies_when: { type: "string", description: "Trigger or applicability condition." },
        content: {
          type: "string",
          description:
            `Memory body: compact self-contained text (50-400 chars) for preference/experience/fact, or full multi-section markdown SOP/runbook for kind='skill' (cite durable absolute script paths: repo path for repo skills, ${assetsPlaceholder} for global helper scripts; never /tmp).`,
        },
        keywords: { type: "string", description: "Key entities, aliases, or identifiers." },
        origin: { type: "string", enum: ["user", "agent"], description: "Source origin." },
        pinned: {
          type: "boolean",
          description:
            "Default false. For kind='preference', set true ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines that belong in every session bootstrap (keep domain/scenario-specific global preferences false for on-demand recall). For kind='skill', pinned=true pins only its title/applies_when into bootstrap title_map (never full body).",
        },
        source_session: { type: "string", description: "Originating session identifier." },
        reason: { type: "string", description: "Optional audit reason." },
        force: {
          type: "boolean",
          description: "Bypass Conflict Guard near-duplicate soft interception.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_update",
    description:
      "Update an existing active memory in place. Optionally pass replaces[] to atomically supersede redundant old memories.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Active memory ID to update." },
        kind: { type: "string", enum: ["preference", "experience", "fact", "skill"] },
        scope: { type: "string" },
        title: { type: "string" },
        applies_when: { type: "string" },
        content: {
          type: "string",
          description:
            `Updated body text (for kind='skill': full markdown SOP citing durable absolute script paths—repo path for repo skills, ${assetsPlaceholder} for global helper scripts; never /tmp).`,
        },
        keywords: { type: "string" },
        origin: { type: "string", enum: ["user", "agent"] },
        pinned: {
          type: "boolean",
          description:
            "Default false (omit unless changing). For kind='preference', set true ONLY for unconditional strong user preferences or explicit must-follow requirements/redlines that belong in every session bootstrap. For kind='skill', pinned=true pins only its title/applies_when into bootstrap title_map (never full body).",
        },
        source_session: { type: "string" },
        reason: { type: "string" },
        replaces: {
          type: "array",
          items: { type: "string" },
          description: "IDs of redundant active memories to atomically mark superseded.",
        },
        expected_updated_at: {
          type: "number",
          description:
            "Optional optimistic concurrency timestamp from memory_search or memory_get. Returns CONFLICT with latest 'current' record if modified concurrently.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "memory_delete",
    description: "Soft-delete an active memory and remove it from FTS5 and vector indexes.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Active memory ID to delete." },
        reason: { type: "string" },
        source_session: { type: "string" },
        expected_updated_at: {
          type: "number",
          description:
            "Optional optimistic concurrency timestamp from memory_search. Returns CONFLICT with latest 'current' record if modified concurrently.",
        },
      },
      additionalProperties: false,
    },
  },
  ]);
}

export const MCP_TOOLS: readonly McpToolDefinition[] = buildMcpToolDefinitions();

function makeError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function makeResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export class McpHandler {
  private readonly store: MemoryStore;
  private readonly tools: readonly McpToolDefinition[];

  constructor(store: MemoryStore) {
    this.store = store;
    this.tools = buildMcpToolDefinitions(store.config.skillAssetsDir);
  }

  async handlePayload(
    payload: unknown,
    writeOptions?: WriteFenceOptions,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return makeError(null, -32600, "Invalid Request: empty batch");
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of payload) {
        const res = await this.handleSingle(item, writeOptions);
        if (res !== null) {
          responses.push(res);
        }
      }
      return responses.length > 0 ? responses : null;
    }
    return this.handleSingle(payload, writeOptions);
  }

  async handleSingle(
    raw: unknown,
    writeOptions?: WriteFenceOptions,
  ): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return makeError(null, -32600, "Invalid Request: expected JSON object");
    }

    const req = raw as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
    const id = hasId ? (req.id ?? null) : null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || req.method.length === 0) {
      return hasId ? makeError(id, -32600, "Invalid Request: missing jsonrpc '2.0' or method") : null;
    }

    // Notifications (no id) require no response
    if (!hasId) {
      return null;
    }

    const params =
      req.params && typeof req.params === "object" && !Array.isArray(req.params)
        ? req.params
        : {};

    switch (req.method) {
      case "initialize": {
        const clientVersion =
          typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        const protocolVersion =
          clientVersion && isSupportedMcpProtocolVersion(clientVersion)
            ? clientVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;
        return makeResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "litemem",
            version: LITEMEM_VERSION,
          },
        });
      }

      case "ping": {
        return makeResult(id, {});
      }

      case "tools/list": {
        return makeResult(id, {
          tools: this.tools,
        });
      }

      case "tools/call": {
        return this.handleToolCall(id, params, writeOptions);
      }

      default: {
        return makeError(id, -32601, `Method not found: ${req.method}`);
      }
    }
  }

  private async handleToolCall(
    id: string | number | null,
    params: Record<string, unknown>,
    writeOptions?: WriteFenceOptions,
  ): Promise<JsonRpcResponse> {
    const name = params.name;
    if (typeof name !== "string" || name.length === 0) {
      return makeError(id, -32602, "Invalid params: missing tool name");
    }

    const args =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      let result: unknown;
      switch (name) {
        case "memory_search":
          writeOptions?.assertWriteAllowed?.();
          result = await this.store.search(args as unknown as SearchParams);
          writeOptions?.assertWriteAllowed?.();
          break;
        case "memory_get": {
          writeOptions?.assertWriteAllowed?.();
          const rawId = typeof args.id === "string" ? args.id.trim() : "";
          if (rawId.length === 0) {
            throw new LiteMemError("INVALID_FIELD", 'Field "id" must be a non-empty string', 400);
          }
          const memory = this.store.getById(rawId);
          if (!memory) {
            throw new LiteMemError("NOT_FOUND", `Memory "${rawId}" not found`, 404);
          }
          if (memory.status !== "active") {
            result = {
              found: false,
              status: memory.status,
              ...(memory.superseded_by ? { superseded_by: memory.superseded_by } : {}),
              memory: null,
            };
          } else {
            this.store.recordUsageHits([memory.id]);
            const updated = this.store.getById(rawId) ?? memory;
            result = { found: true, memory: updated };
          }
          writeOptions?.assertWriteAllowed?.();
          break;
        }
        case "memory_create":
          if (args.pinned !== undefined && typeof args.pinned !== "boolean") {
            throw new LiteMemError("INVALID_FIELD", 'Field "pinned" must be a boolean', 400);
          }
          result = await this.store.create(args as unknown as CreateParams, writeOptions);
          break;
        case "memory_update":
          if (args.pinned !== undefined && typeof args.pinned !== "boolean") {
            throw new LiteMemError("INVALID_FIELD", 'Field "pinned" must be a boolean', 400);
          }
          result = await this.store.update(args as unknown as UpdateParams, writeOptions);
          break;
        case "memory_delete":
          result = await this.store.delete(args as unknown as DeleteParams, writeOptions);
          break;
        default:
          return makeError(id, -32602, `Unknown tool: ${name}`);
      }

      return makeResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      });
    } catch (err) {
      if (err instanceof LiteMemError) {
        const errPayload = {
          error: err.code,
          message: err.message,
          ...(err.details ?? {}),
        };
        return makeResult(id, {
          content: [{ type: "text", text: JSON.stringify(errPayload) }],
          structuredContent: errPayload,
          isError: true,
        });
      }
      return makeError(id, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
