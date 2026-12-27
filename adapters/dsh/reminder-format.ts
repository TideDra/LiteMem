import { consumeStreamTurn } from "./fork-runner.ts";
import {
  REMINDER_DECISION_TOOL_NAME,
  type DshGenerateOptions,
  type DshLlmLike,
  type DshObservedUsage,
} from "./types.ts";

export const REMINDER_PURPOSE = "litemem-fork-reminder";

export function hasReminderDecisionTool(request: Pick<DshGenerateOptions, "tools">): boolean {
  return Boolean(request.tools?.some((tool) => tool.name === REMINDER_DECISION_TOOL_NAME));
}

export async function consumeReminder(
  llm: DshLlmLike,
  request: DshGenerateOptions & { signal: AbortSignal },
  onUsage?: (usage: DshObservedUsage) => void,
): Promise<string | null> {
  if (request.purpose !== REMINDER_PURPOSE) return null;
  const hasTool = hasReminderDecisionTool(request);
  const turn = await consumeStreamTurn(llm, request, request.signal);
  if (turn.usage) onUsage?.(turn.usage);
  if (turn.finishKind === "stop" && turn.toolCalls.length === 0) return turn.text;
  // Hosted operations can produce progress text before the decision. Only the
  // final decision tool call supplies a decision. Never dispatch any local calls.
  if (!hasTool || turn.finishKind !== "tool-calls" || turn.toolCalls.length !== 1) return null;
  const last = turn.blocks.findLast(
    (block) =>
      block.type === "tool-call" ||
      (block.type === "text" && typeof block.text === "string" && block.text.trim()),
  );
  const [call] = turn.toolCalls;
  return call?.name === REMINDER_DECISION_TOOL_NAME && last === call ? call.arguments : null;
}
