import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  deriveConversationStatus,
  stableReplyAfter,
  type StateFacts,
} from "../../domain/state-machine";
import type { ManagedConversation, TargetRegistry } from "../../domain/target-resolver";
import {
  aggregateTelemetry,
  latestModel,
  maxStepIndex,
  parseTranscriptText,
  segmentTurns,
  type TranscriptStep,
  type TranscriptTelemetry,
  type TranscriptTurn,
} from "../../domain/transcript-parser";
import { resolveCallerId, type ResolvedPaths } from "../../infra/paths";
import type { PendingInput, StateStore } from "../../infra/state-store";
import {
  type BrainArtifact,
  type ConversationSummaryRow,
  isConversationArchived,
  listBrainArtifacts,
  resolveConversationDataDir,
  type SummariesReader,
} from "../../infra/summaries-reader";
import { UnconfirmedDeliveryError } from "../../types/protocol";

const INBOUND_TYPES = new Set(["USER_INPUT", "SYSTEM_MESSAGE"]);

export interface ConversationObservation {
  conversationId: string;
  dataDir: string;
  archived: boolean;
  summary: ConversationSummaryRow | undefined;
  managed: ReturnType<StateStore["findByConversationId"]>;
  model: string | null;
  steps: TranscriptStep[];
  turns: TranscriptTurn[];
  telemetry: TranscriptTelemetry;
  artifacts: BrainArtifact[];
  status: ReturnType<typeof deriveConversationStatus>;
  watermarkStep: number;
  unconfirmed: boolean;
  matchedInputTime?: number;
}

export function collectBrainIds(brainDir: string): string[] {
  if (!existsSync(brainDir)) {
    return [];
  }
  return readdirSync(brainDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export function loadTranscriptSteps(
  antigravityDir: string,
  conversationId: string,
): TranscriptStep[] {
  return parseTranscriptText(
    readTranscriptFile(antigravityDir, conversationId, "transcript.jsonl"),
  );
}

export function loadFullTranscriptSteps(
  antigravityDir: string,
  conversationId: string,
): TranscriptStep[] {
  return parseTranscriptText(
    readTranscriptFile(antigravityDir, conversationId, "transcript_full.jsonl"),
  );
}

function readTranscriptFile(antigravityDir: string, conversationId: string, file: string): string {
  const path = join(antigravityDir, "brain", conversationId, ".system_generated", "logs", file);
  if (!existsSync(path)) {
    return "";
  }
  return readFileSync(path, "utf8");
}

export function buildTargetRegistry(
  paths: ResolvedPaths,
  reader: SummariesReader | null,
  store: StateStore | null = null,
): TargetRegistry {
  const managed: ManagedConversation[] =
    store === null
      ? []
      : store.listManaged().map((row) => ({
          shortId: row.shortId,
          conversationId: row.conversationId,
          name: row.name,
          lastName: row.lastName,
          terminated: row.terminated,
        }));
  return {
    managed,
    summaryIds: reader === null ? [] : reader.listConversations().map((row) => row.conversation_id),
    brainIds: collectBrainIds(paths.brainDir),
  };
}

function requestsArtifactFeedback(toolCall: {
  status?: string;
  args?: unknown;
  arguments?: unknown;
}): boolean {
  if (toolCall.status === "DONE" || toolCall.status === "Completed") {
    return false;
  }
  const legacyArgs = toolCall.arguments as { RequestFeedback?: unknown } | null | undefined;
  if (legacyArgs?.RequestFeedback === true) {
    return true;
  }
  const args = toolCall.args as { ArtifactMetadata?: unknown } | null | undefined;
  const meta = args?.ArtifactMetadata;
  if (typeof meta === "object" && meta !== null) {
    return (meta as { RequestFeedback?: unknown }).RequestFeedback === true;
  }
  if (typeof meta === "string" && meta.includes("RequestFeedback")) {
    try {
      const parsed = JSON.parse(meta) as { RequestFeedback?: unknown };
      return parsed.RequestFeedback === true;
    } catch {
      return false;
    }
  }
  return false;
}

export function currentTurnAwaitingArtifactFeedback(steps: TranscriptStep[]): boolean {
  let latestInbound = -1;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step !== undefined && INBOUND_TYPES.has(step.type ?? "")) {
      latestInbound = index;
    }
  }
  if (latestInbound === -1) {
    return false;
  }
  return steps
    .slice(latestInbound + 1)
    .some((step) =>
      (step?.tool_calls ?? []).some((toolCall) => requestsArtifactFeedback(toolCall)),
    );
}

export function countCompletedTurns(turns: TranscriptTurn[]): number {
  return turns.filter((turn) =>
    turn.steps.some((step) => step.type === "PLANNER_RESPONSE" && step.status === "DONE"),
  ).length;
}

export function observeConversation(
  paths: ResolvedPaths,
  reader: SummariesReader | null,
  conversationId: string,
  store: StateStore | null = null,
  stepsArg?: TranscriptStep[],
  expectedInput?: PendingInput,
): ConversationObservation {
  const summary = reader?.getConversation(conversationId);
  const dataDir = resolveConversationDataDir(paths.antigravityDir, conversationId, summary);
  const steps = stepsArg ?? loadTranscriptSteps(dataDir, conversationId);
  const archived = isConversationArchived(dataDir, conversationId);
  const managed = store?.findByConversationId(conversationId) ?? undefined;
  const watermarkStep = managed?.watermarkStep ?? -1;
  const turns = segmentTurns(steps);
  const facts: StateFacts = {
    summary:
      summary === undefined
        ? undefined
        : {
            status: summary.status,
            not_fully_idle: summary.not_fully_idle,
            killed: summary.killed,
          },
    terminated: managed?.terminated ?? 0,
    watermarkStep,
    steps,
    awaitingArtifactFeedback: currentTurnAwaitingArtifactFeedback(steps),
  };
  let status = deriveConversationStatus(facts);
  const pending = expectedInput ?? managed?.pendingInput;
  // An immediate wait still needs a sampled baseline. A later wait can check a dated input.
  const ready =
    status !== "working" &&
    status !== "idle" &&
    !summary?.killed &&
    !managed?.terminated &&
    (steps.at(-1)?.step_index ?? -1) >= (summary?.step_count ?? 0) - 1;
  const match =
    pending && expectedInput?.dir !== null && ready
      ? matchingInput(pending, turns, watermarkStep, dataDir, conversationId)
      : undefined;
  const turn = turns.at(-1)?.steps;
  const final =
    match && status === "done" && turn?.[0] ? stableReplyAfter(turn, turn[0]) : undefined;
  const unconfirmed = !!pending && (!match || predatesInput(final, match.time));
  if (
    !summary?.killed &&
    !managed?.terminated &&
    (unconfirmed || (steps.at(-1)?.step_index ?? -1) < watermarkStep)
  ) {
    status = "working";
  }
  const completedTurns = countCompletedTurns(turns);
  if (store && managed) {
    try {
      if (pending && match && !unconfirmed)
        store.confirmInput(conversationId, pending, match.index);
      if (completedTurns > managed.lastTurn) {
        store.setLastTurn(conversationId, completedTurns);
        managed.lastTurn = completedTurns;
      }
    } catch {
      // best-effort bookkeeping: observation must never fail on a locked db
    }
  }
  return {
    conversationId,
    dataDir,
    archived,
    summary,
    managed,
    model: latestModel(steps) ?? managed?.model ?? null,
    steps,
    turns,
    telemetry: aggregateTelemetry(steps),
    artifacts: listBrainArtifacts(join(dataDir, "brain"), conversationId),
    status,
    watermarkStep,
    unconfirmed,
    matchedInputTime: match?.time,
  };
}

export function currentCallerId(env: Record<string, string | undefined>): string | undefined {
  return resolveCallerId(env);
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// A whole-second timestamp cannot establish order within that second.
function atLogPrecision(time: number, timestamp: string): number {
  return timestamp.includes(".") ? time : Math.floor(time / 1000) * 1000;
}

export function predatesInput(reply: TranscriptStep | undefined, inputTime: number): boolean {
  const time = reply?.created_at;
  return typeof time === "string" && Date.parse(time) < atLogPrecision(inputTime, time);
}

const SYSTEM_HEADER =
  /^<SYSTEM_MESSAGE>\n\[Message\] timestamp=(\S+) sender=\S+ priority=(\S+) content=/m;

function inputContent(step: TranscriptStep, dir: string, id: string) {
  if (!step.truncated_fields?.includes("content")) return step.content;
  return loadFullTranscriptSteps(dir, id).find(
    (s) => s.step_index === step.step_index && s.type === step.type,
  )?.content;
}

export function readInputTime(
  step: TranscriptStep | undefined,
  observation: ConversationObservation,
): number {
  let timestamp = step?.created_at;
  if (timestamp == null && step?.type === "SYSTEM_MESSAGE") {
    timestamp = SYSTEM_HEADER.exec(step.content ?? "")?.[1];
    if (!timestamp && step.truncated_fields?.includes("content")) {
      const text = inputContent(step, observation.dataDir, observation.conversationId);
      timestamp = SYSTEM_HEADER.exec(text ?? "")?.[1];
    }
  }
  return Date.parse(timestamp ?? "");
}

// Only unwrap App input records. A quoted instruction in a reply is not a receipt.
function matchingInput(
  pending: PendingInput,
  turns: TranscriptTurn[],
  watermark: number,
  dir: string | undefined,
  id: string,
) {
  if (!dir || (pending.dir && pending.dir !== dir)) return;
  for (let i = turns.length - 1; i >= 0; i--) {
    const step = turns[i]?.steps[0];
    if (!step || step.step_index < watermark) return;
    let text = inputContent(step, dir, id);
    if (typeof text !== "string") return;
    let timestamp = step.created_at;
    if (step.type === "SYSTEM_MESSAGE") {
      const header = SYSTEM_HEADER.exec(text);
      if (header) {
        const end = text.lastIndexOf("\n</SYSTEM_MESSAGE>");
        if (end < 0) return;
        text = text.slice(header.index + header[0].length, end);
        if (header[2] === "MESSAGE_PRIORITY_LOW" && text.startsWith("[Notice]")) continue;
        timestamp ??= header[1];
      }
    } else if (text.startsWith("<USER_REQUEST>\n")) {
      const end = text.lastIndexOf("\n</USER_REQUEST>");
      if (end < 0) return;
      text = text.slice("<USER_REQUEST>\n".length, end);
    }
    if (typeof timestamp !== "string") return;
    const time = Date.parse(timestamp);
    const since = pending.dir ? atLogPrecision(pending.since, timestamp) : pending.since;
    if (!(time >= since) || digest(text) !== pending.digest) return;
    return { index: step.step_index, time };
  }
}

export async function deliverMessage(
  store: StateStore,
  target: Pick<ConversationObservation, "conversationId" | "steps" | "summary" | "dataDir">,
  message: string,
  send: () => Promise<{ stepIndex?: number }>,
) {
  const { conversationId, steps, summary, dataDir } = target;
  const nextStep = Math.max(maxStepIndex(steps) + 1, summary?.step_count ?? 0);
  const ticket = store.beginDelivery(conversationId, nextStep);
  const since = Date.now();
  const pending = () => ({
    seq: ticket.seq,
    digest: digest(message),
    since,
    dir: summary || steps.length ? dataDir : null,
  });
  try {
    const { stepIndex } = await send();
    const confirmed = stepIndex !== undefined && Number.isSafeInteger(stepIndex) && stepIndex >= 0;
    const expectedInput = confirmed ? undefined : pending();
    const watermarkStep = store.commitDelivery(conversationId, ticket, expectedInput ?? stepIndex);
    return { watermarkStep, expectedInput };
  } catch (error) {
    if (error instanceof UnconfirmedDeliveryError)
      store.commitDelivery(conversationId, ticket, pending());
    else store.rollbackDelivery(conversationId, ticket);
    throw error;
  }
}
