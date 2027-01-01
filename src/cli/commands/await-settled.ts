import { maxStepIndex } from "../../domain/transcript-parser";
import type { ResolvedPaths } from "../../infra/paths";
import type { StateStore } from "../../infra/state-store";
import { openSummariesReader, type SummariesReader } from "../../infra/summaries-reader";
import { TranscriptWatcher } from "../../infra/transcript-watcher";
import type { ConversationStatus } from "../../types/protocol";
import { type ConversationObservation, countCompletedTurns, observeConversation } from "./registry";

export interface SettleOutcome {
  status: ConversationStatus;
  timedOut: boolean;
  durationMs: number;
  observation: ConversationObservation;
}

const SETTLED = new Set<ConversationStatus>(["done", "blocked", "error"]);

export function withCurrentWaitStatus(
  observation: ConversationObservation,
): ConversationObservation {
  const { managed, summary, steps, watermarkStep } = observation;
  if (managed?.terminated === 1 || summary?.killed === 1) {
    return observation;
  }
  // A terminal step can belong to an older turn when a source is delayed.
  const expected = Math.max(watermarkStep, (summary?.step_count ?? 0) - 1);
  return maxStepIndex(steps) < expected ? { ...observation, status: "working" } : observation;
}

export async function awaitSettledStatus(options: {
  paths: ResolvedPaths;
  reader: SummariesReader | null;
  store: StateStore | null;
  conversationId: string;
  timeoutSec: number;
}): Promise<SettleOutcome> {
  const start = Date.now();
  let reader = options.reader;
  let onChange: (() => void) | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const watcher = new TranscriptWatcher({
    antigravityDir: options.paths.antigravityDir,
    conversationId: options.conversationId,
    summariesDbPath: options.paths.summariesDbPath,
    stateDbPath: options.paths.stateDbPath,
    debounceMs: 20,
    fallbackMs: 500,
    onChange: () => onChange?.(),
  });

  const result = new Promise<SettleOutcome>((resolve, reject) => {
    const observe = () =>
      observeConversation(
        options.paths,
        reader,
        options.conversationId,
        options.store,
        watcher.currentSteps(),
      );

    const check = (deadline = false): void => {
      try {
        reader ??= openSummariesReader(options.paths.summariesDbPath, { waitForTable: true });
        watcher.readNewSteps(reader);
        const observation = withCurrentWaitStatus(observe());
        const { status } = observation;
        const timedOut = !SETTLED.has(status);
        if (timedOut && !deadline) {
          return;
        }
        const { managed, turns } = observation;
        if (status === "done" && options.store && managed) {
          const completed = countCompletedTurns(turns);
          if (completed > managed.lastTurn) {
            options.store.setLastTurn(options.conversationId, completed);
          }
        }
        onChange = undefined;
        resolve({ status, timedOut, durationMs: Date.now() - start, observation });
      } catch (error) {
        onChange = undefined;
        reject(error);
      }
    };

    onChange = check;
    watcher.start();
    if (options.timeoutSec > 0) {
      deadlineTimer = setTimeout(() => check(true), options.timeoutSec * 1000);
    }
    check();
  });

  try {
    return await result;
  } finally {
    clearTimeout(deadlineTimer);
    watcher.close();
    if (options.reader === null) {
      reader?.close();
    }
  }
}
