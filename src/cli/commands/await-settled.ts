import type { ResolvedPaths } from "../../infra/paths";
import type { StateStore } from "../../infra/state-store";
import {
  type ConversationSummaryRow,
  openSummariesReader,
  type SummariesReader,
} from "../../infra/summaries-reader";
import { TranscriptWatcher } from "../../infra/transcript-watcher";
import type { ConversationStatus } from "../../types/protocol";
import { type ConversationObservation, countCompletedTurns, observeConversation } from "./registry";

export interface SettleOutcome {
  observation: ConversationObservation;
  status: ConversationStatus;
  timedOut: boolean;
  durationMs: number;
}

const SETTLED = new Set<ConversationStatus>(["done", "blocked", "error"]);

export function createWaitWatcher(
  paths: ResolvedPaths,
  conversationId: string,
  summary: ConversationSummaryRow | undefined,
  onChange: () => void,
): TranscriptWatcher {
  return new TranscriptWatcher({
    antigravityDir: paths.antigravityDir,
    conversationId,
    summary,
    summariesDbPath: paths.summariesDbPath,
    stateDbPath: paths.stateDbPath,
    debounceMs: 20,
    fallbackMs: 500,
    onChange,
  });
}

export async function awaitSettledStatus(options: {
  paths: ResolvedPaths;
  reader: SummariesReader | null;
  allowLateSummaries?: boolean;
  store: StateStore | null;
  conversationId: string;
  timeoutSec: number;
}): Promise<SettleOutcome> {
  const { paths, store, conversationId, timeoutSec } = options;
  let reader = options.reader;
  const start = Date.now();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let onChange: (() => void) | undefined;
  const watcher = createWaitWatcher(
    paths,
    conversationId,
    reader?.getConversation(conversationId),
    () => onChange?.(),
  );

  try {
    return await new Promise<SettleOutcome>((resolve, reject) => {
      const check = (deadline = false): void => {
        try {
          if (!reader && options.allowLateSummaries !== false) {
            reader = openSummariesReader(paths.summariesDbPath, { waitForTable: true });
          }
          watcher.readNewSteps(reader);
          const observation = observeConversation(
            paths,
            reader,
            conversationId,
            store,
            watcher.currentSteps(),
          );
          const { status, managed, turns } = observation;
          const timedOut = !SETTLED.has(status);
          if (timedOut && !deadline) {
            return;
          }
          if (status === "done" && managed && store) {
            const completed = countCompletedTurns(turns);
            if (completed > managed.lastTurn) {
              store.setLastTurn(conversationId, completed);
            }
          }
          onChange = undefined;
          resolve({ observation, status, timedOut, durationMs: Date.now() - start });
        } catch (error) {
          onChange = undefined;
          reject(error);
        }
      };
      onChange = check;
      watcher.start();
      if (timeoutSec > 0) {
        deadlineTimer = setTimeout(() => check(true), timeoutSec * 1000);
      }
      check();
    });
  } finally {
    clearTimeout(deadlineTimer);
    watcher.close();
    if (!options.reader) reader?.close();
  }
}
