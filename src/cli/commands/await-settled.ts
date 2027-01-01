import type { ResolvedPaths } from "../../infra/paths";
import type { StateStore } from "../../infra/state-store";
import {
  type ConversationSummaryRow,
  openSummariesReader,
  type SummariesReader,
} from "../../infra/summaries-reader";
import { TranscriptWatcher } from "../../infra/transcript-watcher";
import type { ConversationStatus } from "../../types/protocol";
import { observeSteps } from "./registry";

export interface WaitOptions {
  paths: ResolvedPaths;
  reader: SummariesReader | null;
  store: StateStore | null;
  timeoutSec: number;
  // Without a step receipt, only a previously sampled directory can confirm a new turn.
  unconfirmedDir?: string | null;
}

export interface SettleOutcome {
  observation: ReturnType<typeof observeSteps>;
  status: ConversationStatus;
  timedOut: boolean;
  durationMs: number;
}

export function isSettled(status: ConversationStatus): boolean {
  return status === "done" || status === "blocked" || status === "error";
}

export function createWait(options: WaitOptions) {
  const { paths, store, timeoutSec } = options;
  const start = Date.now();
  let reader = options.reader;
  const watchers: TranscriptWatcher[] = [];
  let onChange: (() => void) | undefined;

  function watch(conversationId: string, summary?: ConversationSummaryRow) {
    // Database changes affect the entire wait, regardless of which log changed.
    const first = watchers.length === 0;
    const watcher = new TranscriptWatcher({
      antigravityDir: paths.antigravityDir,
      conversationId,
      summary,
      summariesDbPath: first ? paths.summariesDbPath : undefined,
      stateDbPath: first ? paths.stateDbPath : undefined,
      debounceMs: 20,
      fallbackMs: 500,
      onChange: () => onChange?.(),
    });
    watchers.push(watcher);
    return watcher;
  }

  function observe(watcher: TranscriptWatcher) {
    const { conversationId } = watcher;
    const summary = reader?.getConversation(conversationId);
    watcher.readNewSteps(summary);
    const observation = observeSteps(conversationId, summary, watcher.currentSteps(), store);
    if (summary?.killed || observation.managed?.terminated) return observation;
    // A reply, error or approval request can belong to a turn that has already ended.
    if (watcher.lastStepIndex + 1 < (summary?.step_count ?? 0)) {
      observation.status = "working";
    }
    if (options.unconfirmedDir !== undefined && watcher.dataDir !== options.unconfirmedDir) {
      observation.status = "working";
    }
    return observation;
  }

  async function until<T>(
    evaluate: (deadline: boolean, reader: SummariesReader | null) => T | undefined,
  ): Promise<T & { durationMs: number }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T & { durationMs: number }>((resolve, reject) => {
        const check = (deadline = false): void => {
          try {
            reader ??= openSummariesReader(paths.summariesDbPath, { waitForTable: true });
            const result = evaluate(deadline, reader);
            if (result === undefined) return;
            onChange = undefined;
            resolve({ ...result, durationMs: Date.now() - start });
          } catch (error) {
            onChange = undefined;
            reject(error);
          }
        };
        onChange = check;
        for (const watcher of watchers) watcher.start();
        if (timeoutSec > 0) timer = setTimeout(() => check(true), timeoutSec * 1000);
        check();
      });
    } finally {
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      if (!options.reader) reader?.close();
    }
  }

  return { watch, observe, until };
}

export async function awaitSettledStatus(
  options: WaitOptions & { conversationId: string },
): Promise<SettleOutcome> {
  const wait = createWait(options);
  const watcher = wait.watch(
    options.conversationId,
    options.reader?.getConversation(options.conversationId),
  );
  return wait.until((deadline) => {
    const observation = wait.observe(watcher);
    const { status } = observation;
    const timedOut = !isSettled(status);
    if (timedOut && !deadline) return;
    const { managed, completedTurns } = observation;
    if (status === "done" && managed && completedTurns > managed.lastTurn) {
      options.store?.setLastTurn(options.conversationId, completedTurns);
    }
    return { observation, status, timedOut };
  });
}
