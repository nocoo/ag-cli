import { resolveTarget } from "../../domain/target-resolver";
import { latestReply } from "../../domain/transcript-parser";
import { resolvePaths } from "../../infra/paths";
import { type ManagedRow, StateStore } from "../../infra/state-store";
import {
  type ConversationSummaryRow,
  openSummariesReader,
  resolveConversationDataDir,
  type SummariesReader,
} from "../../infra/summaries-reader";
import { AgCliError } from "../../types/protocol";
import { emitJson, emitText, resolveMode, type StreamLike } from "../format";
import { parseCommandFlags } from "../index";
import {
  awaitSettledStatus,
  createWait,
  isSettled,
  type SettleOutcome,
  type WaitOptions,
} from "./await-settled";
import { buildTargetRegistry, currentCallerId, registryFromRows } from "./registry";

const CHILDREN_MODES = new Set(["any", "all"]);

export async function runWaitCommand(
  args: string[],
  context: { env: Record<string, string | undefined>; stdout: StreamLike; stderr: StreamLike },
): Promise<number> {
  const flags = parseCommandFlags(args, { booleans: ["json"], values: ["children", "timeout"] });
  if (flags.positionals.length > 1) {
    throw new AgCliError("invalid_usage", "wait accepts at most one target");
  }
  const childrenMode = flags.values.get("children");
  if (childrenMode !== undefined && !CHILDREN_MODES.has(childrenMode)) {
    throw new AgCliError("invalid_usage", `--children expects any or all, got ${childrenMode}`);
  }
  const timeoutSec = parseTimeout(flags.values.get("timeout"));

  const paths = resolvePaths(context.env);
  const reader = openSummariesReader(paths.summariesDbPath, { waitForTable: true });
  const store = StateStore.open(paths.stateDbPath);
  try {
    const callerId = currentCallerId(context.env);

    if (childrenMode !== undefined) {
      const owner = flags.positionals[0] ?? callerId;
      if (owner === undefined) {
        throw new AgCliError(
          "invalid_usage",
          "missing_target: --children needs a caller conversation",
          {
            hint: "Pass a target or run inside an Antigravity conversation.",
          },
        );
      }
      const managed = store?.listManaged() ?? [];
      const summaries = reader?.listConversations() ?? [];
      const ownerId = resolveOwnerId(owner, registryFromRows(paths, managed, summaries), callerId);
      const outcome = await waitForChildren({
        paths,
        reader,
        store,
        ownerId,
        children: findChildren(managed, summaries, ownerId),
        mode: childrenMode === "any" ? "any" : "all",
        timeoutSec,
      });
      emitWaitResult(context, flags.flags.has("json"), outcome);
      return outcome.timedOut ? 124 : 0;
    }

    const resolved = resolveTarget(
      flags.positionals[0],
      buildTargetRegistry(paths, reader, store),
      { callerId },
    );
    const outcome = await awaitSettledStatus({
      paths,
      reader,
      store,
      conversationId: resolved.conversationId,
      timeoutSec,
    });
    const { observation, timedOut, durationMs } = outcome;
    emitWaitResult(context, flags.flags.has("json"), {
      reason: timedOut ? "timeout" : observation.status,
      timedOut,
      durationMs,
      target: toTargetSummary(observation),
      latestReplyPreview: latestReply(observation.steps)?.content ?? "",
      children: [],
    });
    return outcome.timedOut ? 124 : 0;
  } finally {
    reader?.close();
    store?.close();
  }
}

export interface WaitResult {
  reason: string;
  timedOut: boolean;
  durationMs: number;
  target: {
    conversationId: string;
    shortId: string | null;
    name: string | null;
    status: string;
    turn: number;
    stepCount: number;
  };
  latestReplyPreview: string;
  children: Array<{
    conversationId: string;
    shortId: string | null;
    name: string | null;
    status: string;
  }>;
}

type WaitObservation = SettleOutcome["observation"];

function childEntry({ conversationId, managed, status }: WaitObservation) {
  return {
    conversationId,
    shortId: managed ? `c${managed.shortId}` : null,
    name: managed?.name ?? null,
    status,
  };
}

function toTargetSummary(observation: WaitObservation): WaitResult["target"] {
  return {
    ...childEntry(observation),
    turn: observation.turns.length,
    stepCount: observation.steps.length,
  };
}

interface ChildCandidate {
  conversationId: string;
  summary?: ConversationSummaryRow;
}

function findChildren(
  managed: ManagedRow[],
  summaries: ConversationSummaryRow[],
  ownerId: string,
): ChildCandidate[] {
  const children: ChildCandidate[] = [];
  const native = new Map(summaries.map((row) => [row.conversation_id, row]));
  for (const row of managed) {
    // An adopted conversation can still inherit its native parent.
    if (row.parentId === null && !row.terminated) continue;
    const summary = native.get(row.conversationId);
    native.delete(row.conversationId);
    if (row.parentId === ownerId && !row.terminated && !summary?.killed) {
      children.push({ conversationId: row.conversationId, summary });
    }
  }
  for (const summary of native.values()) {
    if (summary.parent_conversation_id === ownerId && !summary.killed) {
      children.push({ conversationId: summary.conversation_id, summary });
    }
  }
  return children;
}

const HC_OWNER_RE = /^hc:[A-Za-z0-9._-]+$/;

function resolveOwnerId(
  owner: string,
  registry: ReturnType<typeof buildTargetRegistry>,
  callerId: string | undefined,
): string {
  const trimmed = owner.trim();
  try {
    return resolveTarget(trimmed, registry, { callerId }).conversationId;
  } catch (error) {
    if (HC_OWNER_RE.test(trimmed)) {
      return trimmed;
    }
    throw error;
  }
}

async function waitForChildren(
  options: WaitOptions & { ownerId: string; mode: "any" | "all"; children: ChildCandidate[] },
): Promise<WaitResult> {
  const { ownerId, mode, paths, reader } = options;
  const wait = createWait(options);
  const owner = mode === "any" ? reader?.getConversation(ownerId) : undefined;
  const caller = mode === "any" ? wait.watch(ownerId, owner) : undefined;
  // Read before starting the watchers so input arriving during startup counts.
  caller?.readNewSteps();
  let firstNewStep = Math.max((caller?.lastStepIndex ?? -1) + 1, owner?.step_count ?? 0);
  let callerLocated = caller?.dataDir !== undefined;
  const children = options.children.map((child) => wait.watch(child.conversationId, child.summary));

  function hasNewInput(current: SummariesReader | null): boolean {
    if (!caller) return false;
    const summary = callerLocated ? undefined : current?.getConversation(ownerId);
    const added = caller.readNewSteps(summary);
    if (!callerLocated && caller.dataDir) {
      callerLocated = true;
      // Only a newly disclosed sibling can contain an unseen pre-wait history.
      if (caller.dataDir !== resolveConversationDataDir(paths.antigravityDir, ownerId, owner)) {
        firstNewStep = Math.max(firstNewStep, caller.lastStepIndex + 1, summary?.step_count ?? 0);
      }
    }
    return added.some(
      (step) =>
        step.step_index >= firstNewStep &&
        (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE"),
    );
  }

  return wait.until((deadline, current) => {
    const observed: WaitObservation[] = [];
    let pending: WaitObservation | undefined;
    for (const child of children) {
      const observation = wait.observe(child);
      const { status, summary, watermarkStep } = observation;
      if (status === "working" || (status === "idle" && !summary && watermarkStep >= 0)) {
        if (mode === "all" && !deadline) return;
        pending ??= observation;
      }
      observed.push(observation);
    }

    let selected: WaitObservation | undefined;
    let reason: string;
    if (mode === "any") {
      selected = observed.find((child) => isSettled(child.status));
      if (selected) reason = selected.status;
      else if (hasNewInput(current)) reason = "message";
      else if (deadline) reason = "timeout";
      else return;
    } else if (pending) {
      selected = pending;
      reason = "timeout";
    } else {
      selected =
        observed.find((child) => child.status === "error") ??
        observed.find((child) => child.status === "blocked") ??
        observed.at(-1);
      reason = selected && selected.status !== "idle" ? selected.status : "done";
    }
    const target = selected
      ? toTargetSummary(selected)
      : {
          conversationId: ownerId,
          shortId: null,
          name: null,
          status: mode === "all" ? "done" : "working",
          turn: 0,
          stepCount: 0,
        };
    return {
      reason,
      timedOut: reason === "timeout",
      target,
      latestReplyPreview: selected ? (latestReply(selected.steps)?.content ?? "") : "",
      children: observed.map(childEntry),
    };
  });
}

function emitWaitResult(context: { stdout: StreamLike }, json: boolean, result: WaitResult): void {
  const mode = resolveMode({ json, tty: context.stdout.isTTY === true, pipedIsJson: true });
  if (mode === "json") {
    emitJson(context.stdout, result);
    return;
  }
  const label =
    result.target.shortId === null
      ? result.target.conversationId.slice(0, 8)
      : `${result.target.shortId}${result.target.name === null ? "" : ` (${result.target.name})`}`;
  const lines = [
    `${label} · ${result.reason} · ${(result.durationMs / 1000).toFixed(1)}s${result.timedOut ? " (timeout)" : ""}`,
  ];
  if (result.latestReplyPreview.length > 0) {
    lines.push(result.latestReplyPreview.slice(0, 120));
  }
  emitText(context.stdout, lines.join("\n"));
}

function parseTimeout(raw: string | undefined): number {
  if (raw === undefined) {
    return 180;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new AgCliError("invalid_usage", `--timeout expects a non-negative integer, got ${raw}`);
  }
  return value;
}
