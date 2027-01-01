import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assertAlias, assertUuid } from "../domain/validation";
import { AgCliError } from "../types/protocol";

export interface PendingInput {
  seq: number;
  digest: string;
  since: number;
  dir: string | null;
}

export interface ManagedRow {
  shortId: number;
  conversationId: string;
  name: string | null;
  lastName: string | null;
  parentId: string | null;
  cwd: string | null;
  projectId: string | null;
  model: string | null;
  watermarkStep: number;
  lastTurn: number;
  terminated: number;
  deliverySeq: number;
  pendingInput?: PendingInput;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryTicket {
  seq: number;
  watermarkStep: number;
  previousWatermark: number;
  createdRow: boolean;
}

export interface RegisterOptions {
  name?: string;
  parentId?: string;
  cwd?: string;
  projectId?: string;
  model?: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversations (
    short_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL UNIQUE,
    name            TEXT UNIQUE,
    last_name       TEXT,
    parent_id       TEXT,
    cwd             TEXT,
    project_id      TEXT,
    model           TEXT,
    watermark_step  INTEGER NOT NULL DEFAULT -1,
    last_turn       INTEGER NOT NULL DEFAULT 0,
    terminated      INTEGER NOT NULL DEFAULT 0,
    delivery_seq    INTEGER NOT NULL DEFAULT 0,
    receipt_seq     INTEGER NOT NULL DEFAULT 0,
    pending_input   TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS labels (
    conversation_id TEXT NOT NULL,
    key             TEXT NOT NULL,
    value           TEXT NOT NULL,
    PRIMARY KEY (conversation_id, key),
    FOREIGN KEY (conversation_id) REFERENCES conversations(conversation_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS name_reservations (
    name       TEXT PRIMARY KEY,
    token      TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS store_meta (
    key       TEXT PRIMARY KEY,
    int_value INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS delivery_tickets (
    seq                INTEGER PRIMARY KEY,
    conversation_id    TEXT NOT NULL,
    existed            INTEGER NOT NULL,
    previous_watermark INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_id);
  CREATE INDEX IF NOT EXISTS idx_labels_kv ON labels(key, value);
  CREATE INDEX IF NOT EXISTS idx_delivery_tickets_conversation ON delivery_tickets(conversation_id);
`;

type RawRow = Record<string, unknown>;

function migrateSchema(db: DatabaseSync): void {
  const additions = {
    delivery_seq: "INTEGER NOT NULL DEFAULT 0",
    last_name: "TEXT",
    receipt_seq: "INTEGER NOT NULL DEFAULT 0",
    pending_input: "TEXT",
  };
  const missing = () => {
    const columns = db.prepare("PRAGMA table_info(conversations)").all() as unknown as RawRow[];
    const names = new Set(columns.map((column) => column.name));
    return Object.entries(additions).filter(([name]) => !names.has(name));
  };
  if (!missing().length) return;
  db.exec("BEGIN IMMEDIATE;");
  try {
    // Another process may have completed the upgrade while we waited.
    for (const [name, type] of missing())
      db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${type};`);
    db.exec("COMMIT;");
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

function toRow(raw: RawRow): ManagedRow {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    shortId: Number(raw.short_id),
    conversationId: String(raw.conversation_id),
    name: text(raw.name),
    lastName: text(raw.last_name),
    parentId: text(raw.parent_id),
    cwd: text(raw.cwd),
    projectId: text(raw.project_id),
    model: text(raw.model),
    watermarkStep: Number(raw.watermark_step),
    lastTurn: Number(raw.last_turn),
    terminated: Number(raw.terminated),
    deliverySeq: Number(raw.delivery_seq),
    pendingInput: typeof raw.pending_input === "string" ? JSON.parse(raw.pending_input) : undefined,
    createdAt: String(raw.created_at),
    updatedAt: String(raw.updated_at),
  };
}

export class StateStore {
  private constructor(private readonly db: DatabaseSync) {}

  static open(path: string): StateStore | null;
  static open(path: string, options: { create: true }): StateStore;
  static open(path: string, options: { create?: boolean } = {}): StateStore | null {
    if (!options.create && !existsSync(path)) {
      return null;
    }
    if (options.create) {
      mkdirSync(dirname(path), { recursive: true });
    }
    const db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
    migrateSchema(db);
    return new StateStore(db);
  }

  pragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as RawRow | undefined;
    if (row === undefined) {
      return null;
    }
    return Object.values(row)[0] ?? null;
  }

  rawExec(sql: string, ...params: Array<string | number | null>): void {
    this.db.prepare(sql).run(...params);
  }

  beginDelivery(conversationId: string, watermarkStep: number): DeliveryTicket {
    assertUuid(conversationId);
    const now = this.now();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const seq = this.nextSeqLocked();
      const existing = this.db
        .prepare("SELECT watermark_step FROM conversations WHERE conversation_id = ?")
        .get(conversationId) as RawRow | undefined;
      const existed = existing !== undefined;
      const previousWatermark = existed ? Number(existing.watermark_step) : -1;
      const floor = Math.max(watermarkStep, previousWatermark);
      this.db
        .prepare(
          "INSERT INTO delivery_tickets (seq, conversation_id, existed, previous_watermark)" +
            " VALUES (?, ?, ?, ?)",
        )
        .run(seq, conversationId, existed ? 1 : 0, existed ? previousWatermark : null);
      if (existed) {
        this.db
          .prepare(
            "UPDATE conversations SET watermark_step = ?, delivery_seq = ?, updated_at = ?" +
              " WHERE conversation_id = ?",
          )
          .run(floor, seq, now, conversationId);
      } else {
        this.db
          .prepare(
            "INSERT INTO conversations (conversation_id, watermark_step, delivery_seq, created_at, updated_at)" +
              " VALUES (?, ?, ?, ?, ?)",
          )
          .run(conversationId, floor, seq, now, now);
      }
      this.db.exec("COMMIT;");
      return { seq, watermarkStep: floor, previousWatermark, createdRow: !existed };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  commitDelivery(
    conversationId: string,
    ticket: DeliveryTicket,
    receipt?: number | PendingInput,
  ): number {
    const watermark =
      typeof receipt === "number" ? Math.max(ticket.watermarkStep, receipt) : ticket.watermarkStep;
    const pending = typeof receipt === "object" ? JSON.stringify(receipt) : null;
    // Later tickets already captured this step. An older rollback can still undo it.
    if (!pending && watermark === ticket.watermarkStep) {
      const removed = this.db
        .prepare(
          "DELETE FROM delivery_tickets WHERE seq = ? AND conversation_id = ?" +
            " AND NOT EXISTS (SELECT 1 FROM delivery_tickets WHERE conversation_id = ? AND seq < ?)" +
            " AND NOT EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND pending_input IS NOT NULL)",
        )
        .run(ticket.seq, conversationId, conversationId, ticket.seq, conversationId);
      if (removed.changes) return watermark;
    }

    this.commitWatermark(conversationId, watermark, () => {
      const removed = this.db
        .prepare("DELETE FROM delivery_tickets WHERE seq = ? AND conversation_id = ?")
        .run(ticket.seq, conversationId);
      if (!removed.changes) return false;
      this.db
        .prepare(
          "UPDATE conversations SET watermark_step = MAX(watermark_step, ?)," +
            " pending_input = CASE WHEN receipt_seq < ? THEN ? ELSE pending_input END," +
            " receipt_seq = MAX(receipt_seq, ?) WHERE conversation_id = ?",
        )
        .run(watermark, ticket.seq, pending, ticket.seq, conversationId);
      return true;
    });
    return watermark;
  }

  confirmInput(conversationId: string, pending: PendingInput, step: number): void {
    this.commitWatermark(conversationId, step, () => {
      const updated = this.db
        .prepare(
          "UPDATE conversations SET pending_input = NULL, watermark_step = MAX(watermark_step, ?)" +
            " WHERE conversation_id = ? AND receipt_seq = ? AND pending_input IS NOT NULL",
        )
        .run(step, conversationId, pending.seq);
      return !!updated.changes;
    });
  }

  // A later rejection must not undo a step confirmed by a receipt or by the transcript.
  private commitWatermark(id: string, step: number, apply: () => boolean): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      if (apply()) {
        this.db
          .prepare(
            "UPDATE delivery_tickets SET existed = 1, previous_watermark = MAX(COALESCE(previous_watermark, -1), ?)" +
              " WHERE conversation_id = ?",
          )
          .run(step, id);
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private nextSeqLocked(): number {
    this.db
      .prepare(
        "INSERT INTO store_meta (key, int_value) VALUES ('delivery_seq', 1)" +
          " ON CONFLICT(key) DO UPDATE SET int_value = int_value + 1",
      )
      .run();
    const row = this.db
      .prepare("SELECT int_value FROM store_meta WHERE key = 'delivery_seq'")
      .get() as RawRow;
    return Number(row.int_value);
  }

  rollbackDelivery(conversationId: string, ticket: DeliveryTicket): boolean {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const mine = this.db
        .prepare(
          "SELECT seq, conversation_id, existed, previous_watermark FROM delivery_tickets" +
            " WHERE seq = ? AND conversation_id = ?",
        )
        .get(ticket.seq, conversationId) as RawRow | undefined;
      if (mine === undefined) {
        this.db.exec("COMMIT;");
        return false;
      }
      const newer = this.db
        .prepare(
          "SELECT MIN(seq) AS seq FROM delivery_tickets WHERE conversation_id = ? AND seq > ?",
        )
        .get(conversationId, ticket.seq) as RawRow | undefined;
      const newerSeq = newer === undefined || newer.seq === null ? undefined : Number(newer.seq);
      if (newerSeq !== undefined && Number.isInteger(newerSeq)) {
        this.db
          .prepare("UPDATE delivery_tickets SET existed = ?, previous_watermark = ? WHERE seq = ?")
          .run(
            Number(mine.existed),
            mine.previous_watermark === null ? null : Number(mine.previous_watermark),
            newerSeq,
          );
        this.db.prepare("DELETE FROM delivery_tickets WHERE seq = ?").run(ticket.seq);
        this.db.exec("COMMIT;");
        return false;
      }
      const row = this.db
        .prepare("SELECT delivery_seq FROM conversations WHERE conversation_id = ?")
        .get(conversationId) as RawRow | undefined;
      if (row === undefined || Number(row.delivery_seq) !== ticket.seq) {
        this.db.prepare("DELETE FROM delivery_tickets WHERE seq = ?").run(ticket.seq);
        this.db.exec("COMMIT;");
        return false;
      }
      this.db.prepare("DELETE FROM delivery_tickets WHERE seq = ?").run(ticket.seq);
      const earlier = this.db
        .prepare(
          "SELECT seq FROM delivery_tickets WHERE conversation_id = ? AND seq < ?" +
            " ORDER BY seq DESC LIMIT 1",
        )
        .get(conversationId, ticket.seq) as RawRow | undefined;
      const previousWatermark =
        mine.previous_watermark === null ? -1 : Number(mine.previous_watermark);
      if (earlier !== undefined) {
        this.db
          .prepare(
            "UPDATE conversations SET watermark_step = ?, delivery_seq = ?, updated_at = ?" +
              " WHERE conversation_id = ?",
          )
          .run(previousWatermark, Number(earlier.seq), this.now(), conversationId);
      } else if (Number(mine.existed) === 0) {
        this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").run(conversationId);
      } else {
        this.db
          .prepare(
            "UPDATE conversations SET watermark_step = ?, updated_at = ? WHERE conversation_id = ?",
          )
          .run(previousWatermark, this.now(), conversationId);
      }
      this.db.exec("COMMIT;");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  acquireNameReservation(name: string, token: string, ttlMs = 30_000): boolean {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const holder = this.db
        .prepare("SELECT token, created_at FROM name_reservations WHERE name = ?")
        .get(name) as RawRow | undefined;
      if (holder !== undefined) {
        const createdMs = Date.parse(String(holder.created_at));
        const stale = Number.isNaN(createdMs) || Date.now() - createdMs >= ttlMs;
        if (!stale) {
          this.db.exec("COMMIT;");
          return false;
        }
        this.db.prepare("DELETE FROM name_reservations WHERE name = ?").run(name);
      }
      this.db
        .prepare("INSERT INTO name_reservations (name, token, created_at) VALUES (?, ?, ?)")
        .run(name, token, this.now());
      this.db.exec("COMMIT;");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  releaseNameReservation(name: string, token: string): void {
    this.db.prepare("DELETE FROM name_reservations WHERE name = ? AND token = ?").run(name, token);
  }

  private now(): string {
    return new Date().toISOString();
  }

  registerConversation(conversationId: string, options: RegisterOptions): ManagedRow {
    assertUuid(conversationId);
    if (options.name !== undefined) {
      assertAlias(options.name);
    }
    if (options.name !== undefined) {
      const holder = this.db
        .prepare("SELECT conversation_id FROM conversations WHERE name = ?")
        .get(options.name) as RawRow | undefined;
      if (holder !== undefined && String(holder.conversation_id) !== conversationId) {
        throw new AgCliError("name_conflict", `name ${options.name} is already in use`, {
          hint: "Pick another name, use --reuse, or ag-cli rm the old conversation.",
        });
      }
    }
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO conversations (conversation_id, name, parent_id, cwd, project_id, model, created_at, updated_at)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?)" +
          " ON CONFLICT(conversation_id) DO NOTHING",
      )
      .run(
        conversationId,
        options.name ?? null,
        options.parentId ?? null,
        options.cwd ?? null,
        options.projectId ?? null,
        options.model ?? null,
        now,
        now,
      );
    const row = this.findByConversationId(conversationId);
    return row as ManagedRow;
  }

  ensureConversation(conversationId: string, options: RegisterOptions = {}): ManagedRow {
    const existing = this.findByConversationId(conversationId);
    if (existing !== undefined) {
      return existing;
    }
    return this.registerConversation(conversationId, options);
  }

  findByConversationId(conversationId: string): ManagedRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM conversations WHERE conversation_id = ?")
      .get(conversationId) as unknown as RawRow | undefined;
    return row === undefined ? undefined : toRow(row);
  }

  findActiveByName(name: string): ManagedRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM conversations WHERE name = ? AND terminated = 0")
      .get(name) as unknown as RawRow | undefined;
    return row === undefined ? undefined : toRow(row);
  }

  listManaged(options: { activeOnly?: boolean } = {}): ManagedRow[] {
    const sql = options.activeOnly
      ? "SELECT * FROM conversations WHERE terminated = 0 ORDER BY short_id"
      : "SELECT * FROM conversations ORDER BY short_id";
    const rows = this.db.prepare(sql).all() as unknown as RawRow[];
    return rows.map(toRow);
  }

  listLabels(conversationId: string): Array<{ key: string; value: string }> {
    const rows = this.db
      .prepare("SELECT key, value FROM labels WHERE conversation_id = ? ORDER BY key")
      .all(conversationId) as unknown as RawRow[];
    return rows.map((row) => ({ key: String(row.key), value: String(row.value) }));
  }

  setLabels(conversationId: string, pairs: string[]): void {
    if (this.findByConversationId(conversationId) === undefined) {
      throw new AgCliError("not_found", `conversation ${conversationId} is not managed by ag-cli`);
    }
    const parsed = pairs.map((pair) => {
      const separator = pair.indexOf("=");
      if (separator < 1) {
        throw new AgCliError("invalid_usage", `invalid label ${pair}`, {
          hint: "Use key=value or key= to remove.",
        });
      }
      return { key: pair.slice(0, separator), value: pair.slice(separator + 1) };
    });

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const entry of parsed) {
        if (entry.value.length === 0) {
          this.db
            .prepare("DELETE FROM labels WHERE conversation_id = ? AND key = ?")
            .run(conversationId, entry.key);
        } else {
          this.db
            .prepare(
              "INSERT INTO labels (conversation_id, key, value) VALUES (?, ?, ?)" +
                " ON CONFLICT(conversation_id, key) DO UPDATE SET value = excluded.value",
            )
            .run(conversationId, entry.key, entry.value);
        }
      }
      this.db
        .prepare("UPDATE delivery_tickets SET existed = 1 WHERE conversation_id = ?")
        .run(conversationId);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  releaseName(conversationId: string): void {
    this.db
      .prepare("UPDATE conversations SET name = NULL, updated_at = ? WHERE conversation_id = ?")
      .run(this.now(), conversationId);
  }

  setLastTurn(conversationId: string, turns: number): void {
    this.db
      .prepare("UPDATE conversations SET last_turn = ?, updated_at = ? WHERE conversation_id = ?")
      .run(turns, this.now(), conversationId);
  }

  advanceTurn(conversationId: string): void {
    this.db
      .prepare(
        "UPDATE conversations SET last_turn = last_turn + 1, updated_at = ? WHERE conversation_id = ?",
      )
      .run(this.now(), conversationId);
  }

  markTerminated(conversationId: string): void {
    this.db
      .prepare(
        "UPDATE conversations SET terminated = 1, last_name = COALESCE(name, last_name), name = NULL, updated_at = ? WHERE conversation_id = ?",
      )
      .run(this.now(), conversationId);
  }

  removeConversation(conversationId: string): void {
    this.db.prepare("DELETE FROM delivery_tickets WHERE conversation_id = ?").run(conversationId);
    this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").run(conversationId);
  }

  close(): void {
    this.db.close();
  }
}
