import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { McpHandler } from "./mcp.ts";
import type { MemoryStore } from "./store.ts";

export interface StdioBridgeOptions {
  store?: MemoryStore;
  proxyUrl?: string;
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
}

const STREAMABLE_HTTP_ACCEPT = "application/json, text/event-stream";

function isInitializeRequest(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.some(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        (item as { method?: unknown }).method === "initialize",
    );
  }
  return (
    Boolean(payload) &&
    typeof payload === "object" &&
    (payload as { method?: unknown }).method === "initialize"
  );
}

function extractNegotiatedProtocolVersion(parsed: unknown): string | null {
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of candidates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const result = (item as { result?: unknown }).result;
    if (!result || typeof result !== "object" || Array.isArray(result)) continue;
    const version = (result as { protocolVersion?: unknown }).protocolVersion;
    if (typeof version === "string" && version.trim().length > 0) {
      return version.trim();
    }
  }
  return null;
}

function parseSseDataPayloads(raw: string): string[] {
  const payloads: string[] = [];
  let dataLines: string[] = [];

  const flush = (): void => {
    if (dataLines.length > 0) {
      const joined = dataLines.join("\n").trim();
      if (joined.length > 0) {
        payloads.push(joined);
      }
      dataLines = [];
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    }
  }
  flush();
  return payloads;
}

/**
 * Run MCP over newline-delimited JSON-RPC stdio.
 * Either handles requests directly against a local MemoryStore or proxies to an HTTP /mcp endpoint.
 */
export async function runMcpStdio(options: StdioBridgeOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;

  if (!options.store && !options.proxyUrl) {
    throw new Error("runMcpStdio requires either a MemoryStore or a proxyUrl");
  }

  const handler = options.store ? new McpHandler(options.store) : null;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  // Track client-negotiated Streamable HTTP state across the stdio session (no duplicate handshake)
  let negotiatedProtocolVersion: string | null = null;
  let mcpSessionId: string | null = null;

  const writeLine = (obj: unknown): void => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      writeLine({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      });
      continue;
    }

    try {
      if (handler) {
        const res = await handler.handlePayload(payload);
        if (res !== null) {
          writeLine(res);
        }
      } else if (options.proxyUrl) {
        const sendingInitialize = isInitializeRequest(payload);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: STREAMABLE_HTTP_ACCEPT,
        };
        if (!sendingInitialize && negotiatedProtocolVersion) {
          headers["mcp-protocol-version"] = negotiatedProtocolVersion;
        }
        if (mcpSessionId) {
          headers["mcp-session-id"] = mcpSessionId;
        }

        const httpRes = await fetch(options.proxyUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });

        const returnedSessionId = httpRes.headers.get("mcp-session-id");
        if (returnedSessionId && returnedSessionId.trim().length > 0) {
          mcpSessionId = returnedSessionId.trim();
        }

        const text = (await httpRes.text()).trim();
        if (httpRes.status === 202 || httpRes.status === 204) {
          if (text.length === 0) {
            continue;
          }
        }

        if (text.length === 0) {
          continue;
        }

        const contentType = (httpRes.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("text/event-stream")) {
          for (const ssePayload of parseSseDataPayloads(text)) {
            if (sendingInitialize) {
              try {
                const version = extractNegotiatedProtocolVersion(JSON.parse(ssePayload));
                if (version) negotiatedProtocolVersion = version;
              } catch {
                // forward raw payload even if unparseable
              }
            }
            output.write(`${ssePayload}\n`);
          }
          continue;
        }

        if (sendingInitialize) {
          try {
            const version = extractNegotiatedProtocolVersion(JSON.parse(text));
            if (version) {
              negotiatedProtocolVersion = version;
            }
          } catch {
            // ignore non-JSON body here; handled below
          }
        }

        output.write(`${text}\n`);
      }
    } catch (err) {
      errorOutput.write(
        `[litemem mcp-stdio] error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      const id =
        payload && typeof payload === "object" && !Array.isArray(payload) && "id" in payload
          ? ((payload as { id?: string | number | null }).id ?? null)
          : null;
      if (id !== null) {
        writeLine({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    }
  }
}
