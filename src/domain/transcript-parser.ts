export interface ToolCall {
  name?: string;
  status?: string;
  args?: unknown;
  arguments?: unknown;
}

export interface MediaAttachment {
  mime_type?: string;
  uri?: string;
}

export interface TranscriptStep {
  step_index: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  error?: string;
  thinking?: string | null;
  model?: string;
  tool_calls?: ToolCall[];
  media?: MediaAttachment[];
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  truncated_fields?: string[];
}

export interface TranscriptTurn {
  inboundStepIndex: number;
  inboundType: "USER_INPUT" | "SYSTEM_MESSAGE";
  steps: TranscriptStep[];
}

export interface TranscriptTelemetry {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  stepCount: number;
}

const INBOUND_TYPES = new Set(["USER_INPUT", "SYSTEM_MESSAGE"]);

export function parseTranscriptLine(line: string): TranscriptStep | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.step_index !== "number" || !Number.isInteger(candidate.step_index)) {
    return null;
  }
  return candidate as unknown as TranscriptStep;
}

export function parseTranscriptText(text: string): TranscriptStep[] {
  const lines = text.split("\n");
  const steps: TranscriptStep[] = [];
  const completeLines = text.endsWith("\n") ? lines : lines.slice(0, -1);
  for (const line of completeLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const step = parseTranscriptLine(trimmed);
    if (step !== null) {
      steps.push(step);
    }
  }
  return steps;
}

export function segmentTurns(steps: TranscriptStep[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;
  for (const step of steps) {
    if (INBOUND_TYPES.has(step.type ?? "")) {
      current = {
        inboundStepIndex: step.step_index,
        inboundType: step.type as "USER_INPUT" | "SYSTEM_MESSAGE",
        steps: [step],
      };
      turns.push(current);
      continue;
    }
    if (current !== null) {
      current.steps.push(step);
    }
  }
  return turns;
}

function sum(
  steps: TranscriptStep[],
  field: "input_tokens" | "cache_read_tokens" | "output_tokens",
): number {
  return steps.reduce((total, step) => total + (step[field] ?? 0), 0);
}

export function aggregateTelemetry(steps: TranscriptStep[]): TranscriptTelemetry {
  return {
    inputTokens: sum(steps, "input_tokens"),
    cacheReadTokens: sum(steps, "cache_read_tokens"),
    outputTokens: sum(steps, "output_tokens"),
    stepCount: steps.length,
  };
}

export function mergeFullSteps(
  steps: TranscriptStep[],
  fullSteps: TranscriptStep[],
): TranscriptStep[] {
  const fullByIndex = new Map(fullSteps.map((full) => [full.step_index, full]));
  return steps.map((step) => {
    const truncated = step.truncated_fields ?? [];
    if (truncated.length === 0) {
      return step;
    }
    const full = fullByIndex.get(step.step_index);
    if (full === undefined) {
      return step;
    }
    const merged: TranscriptStep = { ...step };
    const fullRecord = full as unknown as Record<string, unknown>;
    const mergedRecord = merged as unknown as Record<string, unknown>;
    for (const field of truncated) {
      if (field in fullRecord) {
        mergedRecord[field] = fullRecord[field];
      }
    }
    return merged;
  });
}

export function maxStepIndex(steps: TranscriptStep[]): number {
  return steps.reduce((max, step) => Math.max(max, step.step_index), -1);
}

const RESOLVED_TOOL_STATUSES = new Set(["DONE", "Completed", "ERROR", "CANCELED", "INVALID"]);
const TERMINAL_STEP_STATUSES = new Set(["DONE", "ERROR", "CANCELED", "INVALID"]);
const TURN_BOUNDARY_TYPES = new Set(["USER_INPUT", "SYSTEM_MESSAGE", "PLANNER_RESPONSE"]);

export function hasPendingToolCalls(step: TranscriptStep): boolean {
  return (step.tool_calls ?? []).some(
    (toolCall) =>
      typeof toolCall.status === "string" && !RESOLVED_TOOL_STATUSES.has(toolCall.status),
  );
}

export function isToolInvocationStep(step: TranscriptStep): boolean {
  const toolCalls = step.tool_calls ?? [];
  return (
    step.type === "PLANNER_RESPONSE" &&
    toolCalls.length > 0 &&
    toolCalls.every((toolCall) => toolCall.status === undefined)
  );
}

export function hasClosedToolResults(steps: TranscriptStep[], index: number): boolean {
  const step = steps[index];
  if (step === undefined || !isToolInvocationStep(step)) {
    return true;
  }
  const expected = step.tool_calls?.length ?? 0;
  let completed = 0;
  for (let next = index + 1; next < steps.length; next += 1) {
    const candidate = steps[next];
    if (candidate === undefined || TURN_BOUNDARY_TYPES.has(candidate.type ?? "")) {
      break;
    }
    if (
      candidate.type === "GENERIC" &&
      typeof candidate.status === "string" &&
      TERMINAL_STEP_STATUSES.has(candidate.status)
    ) {
      completed += 1;
    }
  }
  return completed >= expected;
}

export function isStablePlannerReplyAt(steps: TranscriptStep[], index: number): boolean {
  const step = steps[index];
  if (step === undefined) {
    return false;
  }
  return (
    step.type === "PLANNER_RESPONSE" &&
    step.status === "DONE" &&
    !hasPendingToolCalls(step) &&
    hasClosedToolResults(steps, index)
  );
}

export function latestReply(steps: TranscriptStep[]): TranscriptStep | undefined {
  let reply: TranscriptStep | undefined;
  let fallback: TranscriptStep | undefined;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step !== undefined && isStablePlannerReplyAt(steps, index)) {
      fallback = step;
      if (!isToolInvocationStep(step) || (step.content ?? "").length > 0) {
        reply = step;
      }
    }
  }
  return reply ?? fallback;
}

export function latestModel(steps: TranscriptStep[]): string | null {
  let model: string | null = null;
  for (const step of steps) {
    if (
      step.type === "PLANNER_RESPONSE" &&
      typeof step.model === "string" &&
      step.model.trim().length > 0
    ) {
      model = step.model.trim();
    }
  }
  return model;
}
