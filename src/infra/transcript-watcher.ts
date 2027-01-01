import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  existsSync,
  type FSWatcher,
  openSync,
  readSync,
  type Stats,
  statSync,
  watch,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { parseTranscriptText, type TranscriptStep } from "../domain/transcript-parser";
import {
  type ConversationSummaryRow,
  resolveConversationDataDir,
  type SummariesReader,
} from "./summaries-reader";

export type WatchChangeSource = "transcript" | "summaries" | "state";

export interface TranscriptWatcherOptions {
  antigravityDir: string;
  conversationId: string;
  summary?: Pick<ConversationSummaryRow, "source" | "app_data_dir">;
  summariesDbPath?: string;
  stateDbPath?: string;
  debounceMs?: number;
  fallbackMs?: number;
  onChange: (source: WatchChangeSource) => void;
}

interface FileCursor {
  byteOffset: number;
  partial: Buffer[];
  inode: number | null;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  lastStepIndex: number;
  hash: Hash;
  contentHash: string;
}

interface TranscriptPaths {
  dataDir: string;
  brain: string;
  conversation: string;
  logs: string;
  transcript: string;
  full: string;
}

function splitRecords(partial: Buffer[], bytes: Buffer): { text: string; partial: Buffer[] } {
  const end = bytes.lastIndexOf(10) + 1; // LF cannot occur within a UTF-8 code point.
  if (end === 0) {
    return { text: "", partial: [...partial, bytes] };
  }
  const complete = bytes.subarray(0, end);
  return {
    text: (partial.length === 0 ? complete : Buffer.concat([...partial, complete])).toString(
      "utf8",
    ),
    partial: end === bytes.length ? [] : [bytes.subarray(end)],
  };
}

export class TranscriptWatcher {
  private readonly antigravityDir: string;
  private readonly conversationId: string;
  private readonly debounceMs: number;
  private readonly fallbackMs: number;
  private summary: TranscriptWatcherOptions["summary"];
  private resolvedPaths: TranscriptPaths | undefined;
  private readonly summariesDbPath: string | undefined;
  private readonly stateDbPath: string | undefined;
  private readonly onChange: (source: WatchChangeSource) => void;

  private transcript: FileCursor = TranscriptWatcher.emptyCursor();
  private full: FileCursor = TranscriptWatcher.emptyCursor();
  private cachedSteps: TranscriptStep[] = [];
  private watchers: FSWatcher[] = [];
  private watchedDirs = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private fallbackTimer: ReturnType<typeof setInterval> | undefined;
  private lastTranscriptStat: { size: number; mtimeMs: number } = { size: -1, mtimeMs: -1 };
  private lastDataVersion: number | null = null;
  private lastStateMtime: number | null = null;
  private lastStateDataVersion: number | null = null;
  private summariesProbe: DatabaseSync | null = null;
  private stateProbe: DatabaseSync | null = null;
  private closed = false;
  private generationCount = 0;

  constructor(options: TranscriptWatcherOptions) {
    this.antigravityDir = options.antigravityDir;
    this.conversationId = options.conversationId;
    this.debounceMs = options.debounceMs ?? 20;
    this.fallbackMs = options.fallbackMs ?? 2000;
    this.summariesDbPath = options.summariesDbPath;
    this.stateDbPath = options.stateDbPath;
    this.onChange = options.onChange;
    this.summary = options.summary;
  }

  private get paths(): TranscriptPaths {
    if (this.resolvedPaths !== undefined) {
      return this.resolvedPaths;
    }
    const dataDir = resolveConversationDataDir(
      this.antigravityDir,
      this.conversationId,
      this.summary,
    );
    const brain = join(dataDir, "brain");
    const conversation = join(brain, this.conversationId);
    const logs = join(conversation, ".system_generated", "logs");
    const paths = {
      dataDir,
      brain,
      conversation,
      logs,
      transcript: join(logs, "transcript.jsonl"),
      full: join(logs, "transcript_full.jsonl"),
    };
    if (existsSync(paths.transcript)) {
      this.resolvedPaths = paths;
    }
    return paths;
  }

  get dataDir(): string | undefined {
    return this.resolvedPaths?.dataDir;
  }

  private static emptyCursor(): FileCursor {
    return {
      byteOffset: 0,
      partial: [],
      inode: null,
      size: 0,
      mtimeMs: 0,
      ctimeMs: 0,
      lastStepIndex: -1,
      hash: createHash("sha256"),
      contentHash: "",
    };
  }

  get generation(): number {
    return this.generationCount;
  }

  start(): void {
    if (this.closed) {
      return;
    }
    const paths = this.paths;
    this.attachWatchDir(paths.logs);
    this.attachWatchDir(paths.conversation);
    this.attachWatchDir(paths.brain);
    if (this.summariesDbPath !== undefined) {
      this.attachWatchDir(dirname(this.summariesDbPath));
      this.primeSummariesBaseline();
    }
    if (this.stateDbPath !== undefined) {
      this.attachWatchDir(dirname(this.stateDbPath));
      this.primeStateBaseline();
    }
    this.primeTranscriptBaseline(paths.transcript);
    this.fallbackTimer = setInterval(() => {
      this.fallbackCheck();
    }, this.fallbackMs);
  }

  private attachWatchDir(dir: string): void {
    if (this.watchedDirs.has(dir) || !existsSync(dir)) {
      return;
    }
    try {
      this.watchers.push(
        watch(dir, () => {
          this.schedule();
        }),
      );
      this.watchedDirs.add(dir);
    } catch {
      // directory vanished between existsSync and watch; the fallback timer still covers it
    }
  }

  private primeTranscriptBaseline(path: string): void {
    if (!existsSync(path)) {
      return;
    }
    const stats = statSync(path);
    this.lastTranscriptStat = { size: stats.size, mtimeMs: stats.mtimeMs };
  }

  private primeSummariesBaseline(): void {
    this.lastDataVersion = this.readDataVersion();
  }

  private primeStateBaseline(): void {
    if (this.stateDbPath === undefined || !existsSync(this.stateDbPath)) {
      return;
    }
    this.lastStateMtime = statSync(this.stateDbPath).mtimeMs;
    this.lastStateDataVersion = this.readStateDataVersion();
  }

  private readStateDataVersion(): number | null {
    if (this.closed) {
      return null;
    }
    if (this.stateDbPath === undefined || !existsSync(this.stateDbPath)) {
      return null;
    }
    try {
      if (this.stateProbe === null) {
        const db = new DatabaseSync(this.stateDbPath);
        db.exec("PRAGMA query_only = ON;");
        db.exec("PRAGMA busy_timeout = 3000;");
        this.stateProbe = db;
      }
      const row = this.stateProbe.prepare("PRAGMA data_version").get() as {
        data_version: number;
      };
      return row.data_version;
    } catch {
      return null;
    }
  }

  private readDataVersion(): number | null {
    if (this.closed) {
      return null;
    }
    if (this.summariesDbPath === undefined || !existsSync(this.summariesDbPath)) {
      return null;
    }
    try {
      if (this.summariesProbe === null) {
        const db = new DatabaseSync(this.summariesDbPath);
        db.exec("PRAGMA query_only = ON;");
        db.exec("PRAGMA busy_timeout = 3000;");
        this.summariesProbe = db;
      }
      const row = this.summariesProbe.prepare("PRAGMA data_version").get() as {
        data_version: number;
      };
      return row.data_version;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    if (this.fallbackTimer !== undefined) {
      clearInterval(this.fallbackTimer);
    }
    for (const watcher of this.watchers) {
      watcher.close();
    }
    this.watchers = [];
    this.watchedDirs.clear();
    this.summariesProbe?.close();
    this.summariesProbe = null;
    this.stateProbe?.close();
    this.stateProbe = null;
  }

  private schedule(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.closed) {
        return;
      }
      this.onChange("transcript");
    }, this.debounceMs);
  }

  private fallbackCheck(): void {
    if (this.closed) {
      return;
    }
    let transcriptChanged = false;
    const path = this.paths.transcript;
    if (existsSync(path)) {
      const stats = statSync(path);
      if (
        stats.size !== this.lastTranscriptStat.size ||
        stats.mtimeMs !== this.lastTranscriptStat.mtimeMs
      ) {
        this.lastTranscriptStat = { size: stats.size, mtimeMs: stats.mtimeMs };
        transcriptChanged = true;
      }
    }
    if (transcriptChanged) {
      this.onChange("transcript");
      if (this.closed) {
        return;
      }
    }

    const dataVersion = this.readDataVersion();
    if (dataVersion !== null) {
      if (dataVersion !== this.lastDataVersion) {
        this.onChange("summaries");
        if (this.closed) {
          return;
        }
      }
      this.lastDataVersion = dataVersion;
    }

    if (this.stateDbPath !== undefined && existsSync(this.stateDbPath)) {
      const mtimeMs = statSync(this.stateDbPath).mtimeMs;
      const mtimeChanged = this.lastStateMtime !== null && mtimeMs !== this.lastStateMtime;
      this.lastStateMtime = mtimeMs;
      const dataVersion = this.readStateDataVersion();
      const versionChanged =
        dataVersion !== null &&
        this.lastStateDataVersion !== null &&
        dataVersion !== this.lastStateDataVersion;
      if (dataVersion !== null) {
        this.lastStateDataVersion = dataVersion;
      }
      if (mtimeChanged || versionChanged) {
        this.onChange("state");
        if (this.closed) {
          return;
        }
      }
    }

    this.attachLateLogsDir();
  }

  private attachLateLogsDir(): void {
    if (this.closed) {
      return;
    }
    const logsDir = this.paths.logs;
    if (!this.watchedDirs.has(logsDir) && existsSync(logsDir)) {
      this.attachWatchDir(logsDir);
      this.onChange("transcript");
    }
  }

  readNewSteps(reader?: SummariesReader | null): TranscriptStep[] {
    if (this.resolvedPaths === undefined && reader) {
      this.summary = reader.getConversation(this.conversationId) ?? this.summary;
    }
    const steps = this.readIncremental(
      this.paths.transcript,
      this.transcript,
      (cursor) => {
        this.transcript = cursor;
      },
      () => {
        this.cachedSteps = [];
      },
    );
    if (steps.length > 0) {
      this.cachedSteps = [...this.cachedSteps, ...steps];
    }
    return steps;
  }

  readNewFullSteps(): TranscriptStep[] {
    return this.readIncremental(
      this.paths.full,
      this.full,
      (cursor) => {
        this.full = cursor;
      },
      undefined,
    );
  }

  currentSteps(): TranscriptStep[] {
    return this.cachedSteps;
  }

  private static resetCursor(cursor: FileCursor): void {
    cursor.byteOffset = 0;
    cursor.partial = [];
    cursor.hash = createHash("sha256");
    cursor.contentHash = "";
    cursor.lastStepIndex = -1;
  }

  private static recordStat(cursor: FileCursor, stats: Stats): void {
    cursor.inode = stats.ino;
    cursor.size = stats.size;
    cursor.mtimeMs = stats.mtimeMs;
    cursor.ctimeMs = stats.ctimeMs;
  }

  private static isUnchanged(cursor: FileCursor, stats: Stats): boolean {
    return (
      stats.size === cursor.byteOffset &&
      stats.mtimeMs === cursor.mtimeMs &&
      stats.ctimeMs === cursor.ctimeMs &&
      cursor.inode !== null &&
      stats.ino === cursor.inode
    );
  }

  private static hashPrefix(path: string, length: number): string {
    if (length <= 0) {
      return "";
    }
    const fd = openSync(path, "r");
    try {
      const hash = createHash("sha256");
      let offset = 0;
      while (offset < length) {
        const chunk = Math.min(64 * 1024, length - offset);
        const buffer = Buffer.alloc(chunk);
        const bytes = readSync(fd, buffer, 0, chunk, offset);
        if (bytes <= 0) {
          break;
        }
        hash.update(buffer.subarray(0, bytes));
        offset += bytes;
      }
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  }

  private readIncremental(
    path: string,
    cursor: FileCursor,
    replace: (cursor: FileCursor) => void,
    onRewrite?: () => void,
  ): TranscriptStep[] {
    if (!existsSync(path)) {
      TranscriptWatcher.resetCursor(cursor);
      this.generationCount += 1;
      onRewrite?.();
      replace(cursor);
      return [];
    }
    const stats = statSync(path);
    if (TranscriptWatcher.isUnchanged(cursor, stats)) {
      return [];
    }
    if (stats.size > cursor.byteOffset && stats.ino === cursor.inode && cursor.byteOffset > 4096) {
      const fast = this.tryFastAppend(path, cursor, stats, replace);
      if (fast !== null) {
        return fast;
      }
    }
    const onDiskPrefix = TranscriptWatcher.hashPrefix(
      path,
      Math.min(stats.size, cursor.byteOffset),
    );
    const rewritten =
      stats.size < cursor.byteOffset ||
      (cursor.inode !== null && stats.ino !== cursor.inode) ||
      onDiskPrefix !== cursor.contentHash;
    if (rewritten) {
      TranscriptWatcher.resetCursor(cursor);
      this.generationCount += 1;
      onRewrite?.();
      replace(cursor);
    }
    if (stats.size === cursor.byteOffset) {
      return [];
    }
    const fd = openSync(path, "r");
    try {
      let steps: TranscriptStep[] = [];
      let offset = cursor.byteOffset;
      while (offset < stats.size) {
        const length = Math.min(64 * 1024, stats.size - offset);
        const buffer = Buffer.alloc(length);
        const bytes = readSync(fd, buffer, 0, length, offset);
        if (bytes <= 0) {
          break;
        }
        offset += bytes;
        const data = buffer.subarray(0, bytes);
        cursor.hash.update(data);
        const { text, partial } = splitRecords(cursor.partial, data);
        cursor.partial = partial;
        const parsed = parseTranscriptText(text);
        if (parsed.length > 0) {
          steps = [...steps, ...parsed];
        }
      }
      cursor.byteOffset = offset;
      TranscriptWatcher.recordStat(cursor, stats);
      for (const step of steps) {
        if (step.step_index > cursor.lastStepIndex) {
          cursor.lastStepIndex = step.step_index;
        }
      }
      cursor.contentHash = cursor.hash.copy().digest("hex");
      replace(cursor);
      return steps;
    } finally {
      closeSync(fd);
    }
  }

  private tryFastAppend(
    path: string,
    cursor: FileCursor,
    stats: Stats,
    replace: (cursor: FileCursor) => void,
  ): TranscriptStep[] | null {
    const fd = openSync(path, "r");
    try {
      const chunks: Buffer[] = [];
      let offset = cursor.byteOffset;
      while (offset < stats.size) {
        const length = Math.min(64 * 1024, stats.size - offset);
        const buffer = Buffer.alloc(length);
        const bytes = readSync(fd, buffer, 0, length, offset);
        if (bytes <= 0) {
          return null;
        }
        chunks.push(buffer.subarray(0, bytes));
        offset += bytes;
      }
      const appended = Buffer.concat(chunks);
      const { text, partial } = splitRecords(cursor.partial, appended);
      const completeLines = text.split("\n").filter((line) => line.trim().length > 0);
      const parsed = parseTranscriptText(text);
      if (parsed.length !== completeLines.length) {
        return null;
      }
      let lastIndex = cursor.lastStepIndex;
      for (const step of parsed) {
        if (step.step_index <= lastIndex) {
          return null;
        }
        lastIndex = step.step_index;
      }
      cursor.partial = partial;
      cursor.byteOffset = stats.size;
      cursor.hash.update(appended);
      cursor.contentHash = cursor.hash.copy().digest("hex");
      TranscriptWatcher.recordStat(cursor, stats);
      cursor.lastStepIndex = lastIndex;
      replace(cursor);
      return parsed;
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }
}
