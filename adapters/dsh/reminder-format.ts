import { consumeStreamTurn } from "./fork-runner.ts";
import type { DshGenerateOptions, DshLlmLike } from "./types.ts";

export const REMINDER_PURPOSE = "litemem-fork-reminder";
const DECISION_TOOL = "litemem_decision";

// A pi Tool declaration only. There is no executor or registration in DSH.
function decisionTool() {
  return {
    name: DECISION_TOOL,
    description: "Submit one private review decision. Pass with a null hint, or continue with a short correction.",
    parameters: {
      type: "object",
      properties: {
        decision: { type: "string", enum: ["pass", "continue"] },
        hint: { type: ["string", "null"] },
      },
      required: ["decision", "hint"],
      additionalProperties: false,
    },
    constrainedSampling: { type: "json_schema", strict: "prefer" },
  } as const;
}

interface PiMessage {
  role: string;
  content: unknown;
  toolsAdded?: readonly { name: string }[];
}
interface PiContext {
  messages: readonly PiMessage[];
  tools?: readonly { name: string }[];
}
interface PiModels {
  streamSimple(model: unknown, context: PiContext, options: { toolChoice?: string }): unknown;
}
interface Adapter {
  streamWithSnapshot?(options: DshGenerateOptions, snapshot: { models: PiModels }): unknown;
  delegateFor?(snapshot: unknown, detail: { nativeWebSearch?: boolean }): Adapter;
  prepareCall?(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: { toolUpdate?: string; nativeWebSearch?: boolean };
  }>;
}
interface Runtime extends DshLlmLike {
  adapters?: Map<string, { adapter: Adapter }>;
}

interface Review {
  declared: boolean;
  hasSearch: boolean;
}

// DSH drops constrainedSampling when projecting tool schemas to pi. Decorate
// only this request's pi context after projection. Never patch a shared instance.
function overlay<T extends object>(base: T, overrides: Partial<T>): T {
  return Object.create(base, Object.getOwnPropertyDescriptors(overrides));
}

function addDecisionTool(context: PiContext): PiContext | undefined {
  const { messages, tools } = context;
  const instruction = messages.at(-2);
  const trigger = messages.at(-1);
  if (instruction?.role !== "system" || trigger?.role !== "user") return;
  // Some transports need an initial tool to anchor all following additions.
  if (!tools?.length && !messages[0]?.toolsAdded?.length) return;
  const conflicts = (tool: { name: string }) => tool.name === DECISION_TOOL;
  if (tools?.some(conflicts) || messages.some(m => m.toolsAdded?.some(conflicts))) return;
  return {
    ...context,
    messages: [
      ...messages.slice(0, -2),
      { ...instruction, toolsAdded: [...(instruction.toolsAdded ?? []), decisionTool()] },
      { ...trigger, content: `Submit the JSON decision now via ${DECISION_TOOL} exactly once. No prose or other calls.` },
    ],
  };
}

function withDecisionTool(adapter: Adapter, review: Review, nativeSearch = false): Adapter {
  const prepare = adapter.prepareCall;
  if (typeof adapter.streamWithSnapshot !== "function" || typeof prepare !== "function") return adapter;
  const stream = adapter.streamWithSnapshot.bind(adapter);
  let incremental = false;
  let hostedSearch = false;
  return overlay(adapter, {
    async prepareCall(...args) {
      const call = await prepare.apply(this, args);
      // Use this generation's capabilities. An unconfirmed addition can cause
      // pi to fold the private tool into the leading system message.
      incremental = call.model.toolUpdate === "addition-only" || call.model.toolUpdate === "in-history";
      hostedSearch = review.hasSearch && (nativeSearch || call.model.nativeWebSearch === true);
      return call;
    },
    streamWithSnapshot(request, snapshot) {
      const { models } = snapshot;
      if ((!incremental && !hostedSearch) || typeof models?.streamSimple !== "function") {
        return stream(request, snapshot);
      }
      const local = overlay(models, {
        streamSimple(model, context, options) {
          // A hosted search can run before a local dispatcher sees a call.
          // pi's portable "none" also disables the private decision tool.
          if (hostedSearch) return models.streamSimple(model, context, { ...options, toolChoice: "none" });
          const updated = options.toolChoice !== "none" && addDecisionTool(context);
          if (!updated) return models.streamSimple(model, context, options);
          review.declared = true;
          return models.streamSimple(model, updated, options);
        },
      });
      return stream(request, { ...snapshot, models: local });
    },
  });
}

function reviewRuntime(llm: Runtime, provider: string, review: Review): DshLlmLike {
  const registry = llm.adapters;
  if (!(registry instanceof Map)) return llm;
  const adapter = registry.get(provider)?.adapter;
  if (!adapter) return llm;

  // Some adapters select a delegate only when preparing the model call.
  const delegate = typeof adapter.delegateFor === "function" && adapter.delegateFor.bind(adapter);
  const local = delegate
    ? overlay(adapter, {
        delegateFor: (snapshot, detail) =>
          withDecisionTool(delegate(snapshot, detail), review, detail?.nativeWebSearch === true),
      })
    : withDecisionTool(adapter, review);
  if (local === adapter) return llm;
  const adapters = new Map(registry);
  // DSH checks adapter identity to decide whether to keep replay metadata.
  for (const [name, registration] of registry) {
    if (registration.adapter === adapter) adapters.set(name, { ...registration, adapter: local });
  }
  return overlay(llm, { adapters });
}

export async function consumeReminder(
  llm: DshLlmLike,
  request: DshGenerateOptions & { signal: AbortSignal },
): Promise<string | null> {
  if (request.purpose !== REMINDER_PURPOSE) return null;
  const review: Review = {
    declared: false,
    hasSearch: !!request.tools?.some(t => t.name === "web_search"),
  };
  const runtime = reviewRuntime(llm, request.provider, review);
  const turn = await consumeStreamTurn(runtime, request, request.signal);
  if (turn.finishKind === "stop" && turn.toolCalls.length === 0) return turn.text;
  const [call] = turn.toolCalls;
  if (review.declared && turn.finishKind === "tool-calls" && turn.toolCalls.length === 1 &&
      call?.name === DECISION_TOOL && !turn.text) return call.arguments;
  return null;
}
