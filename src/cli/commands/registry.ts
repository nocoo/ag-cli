import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { deriveConversationStatus, type StateFacts } from "../../domain/state-machine";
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
import type { StateStore } from "../../infra/state-store";
import {
  type BrainArtifact,
  type ConversationSummaryRow,
  isConversationArchived,
  listBrainArtifacts,
  resolveConversationDataDir,
  type SummariesReader,
} from "../../infra/summaries-reader";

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
  return registryFromRows(paths, store?.listManaged() ?? [], reader?.listConversations() ?? []);
}

export function registryFromRows(
  paths: ResolvedPaths,
  managed: ManagedConversation[],
  summaries: ConversationSummaryRow[],
): TargetRegistry {
  return {
    managed,
    summaryIds: summaries.map((row) => row.conversation_id),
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
): ConversationObservation {
  const summary = reader?.getConversation(conversationId);
  const dataDir = resolveConversationDataDir(paths.antigravityDir, conversationId, summary);
  const steps = stepsArg ?? loadTranscriptSteps(dataDir, conversationId);
  const observation = observeSteps(conversationId, summary, steps, store);
  return {
    ...observation,
    dataDir,
    archived: isConversationArchived(dataDir, conversationId),
    model: latestModel(steps) ?? observation.managed?.model ?? null,
    telemetry: aggregateTelemetry(steps),
    artifacts: listBrainArtifacts(join(dataDir, "brain"), conversationId),
  };
}

export function observeSteps(
  conversationId: string,
  summary: ConversationSummaryRow | undefined,
  steps: TranscriptStep[],
  store: StateStore | null,
) {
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
  const status = deriveConversationStatus(facts);
  const completedTurns = managed ? countCompletedTurns(turns) : 0;
  if (store !== null && managed !== undefined && completedTurns > managed.lastTurn) {
    try {
      store.setLastTurn(conversationId, completedTurns);
      managed.lastTurn = completedTurns;
    } catch {
      // best-effort bookkeeping: observation must never fail on a locked db
    }
  }
  return { conversationId, summary, managed, steps, turns, status, watermarkStep, completedTurns };
}

export function currentCallerId(env: Record<string, string | undefined>): string | undefined {
  return resolveCallerId(env);
}

export async function deliverMessage(
  store: StateStore,
  target: Pick<ConversationObservation, "conversationId" | "steps" | "summary" | "dataDir">,
  send: () => Promise<{ stepIndex?: number }>,
) {
  const { conversationId, steps, summary, dataDir } = target;
  const nextStep = Math.max(maxStepIndex(steps) + 1, summary?.step_count ?? 0);
  const ticket = store.beginDelivery(conversationId, nextStep);
  try {
    const { stepIndex } = await send();
    const confirmed = stepIndex !== undefined && Number.isSafeInteger(stepIndex) && stepIndex >= 0;
    const watermarkStep = store.commitDelivery(
      conversationId,
      ticket,
      confirmed ? stepIndex : undefined,
    );
    const sampledDir = summary || steps.length ? dataDir : null;
    return { watermarkStep, unconfirmedDir: confirmed ? undefined : sampledDir };
  } catch (error) {
    store.rollbackDelivery(conversationId, ticket);
    throw error;
  }
}
