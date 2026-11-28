import { DurableObject } from "cloudflare:workers";
import type {
  ActiveRosterState,
  CustomMode,
  CustomModeSpec,
  DeviceSnapshot,
  DeviceStatus,
  HostStateResponse,
  LibraryQuestion,
  PollItemDevice,
  PollItemHost,
  PollMode,
  PollPhase,
  PollReportDetail,
  PollReportSummary,
  ReportQuestion,
  RosterConfig,
  RosterMode,
  SessionContext,
  SocketAttachment,
} from "./types.js";
import {
  DEFAULT_DEVICE_LIMIT,
  MAX_ALIAS_LENGTH,
  MAX_BATCH_POLLS,
  MAX_CUSTOM_MODES,
  MAX_DEVICE_LIMIT,
  MAX_MESSAGE_BYTES,
  OTP_COOLDOWN_MS,
  OTP_HOURLY_EMAIL_LIMIT,
  OTP_HOURLY_IP_LIMIT,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  SESSION_TTL_MS,
  ValidationError,
  isStrictInt,
  modeSummary,
  normalizeEmail,
  parseCustomModeInput,
  randomHex,
  randomJoinCode,
  randomOtpCode,
  readDeadline,
  readQuestion,
  sha256Hex,
  timingSafeEqualStrings,
} from "./validation.js";

interface PollRow {
  id: string;
  room_id: string;
  title: string;
  options: string;
  phase: PollPhase;
  created: number;
  deadline_at_ms: number | null;
  batch_id: string;
  mode: PollMode;
  mode_meta: string | null;
  correct_choice: number | null;
  history_deleted: number;
  roster_mode: RosterMode;
  roster_devices: string;
  roster_allow_late: number;
  roster_eligible: string | null;
  excluded_see_results: number;
  [key: string]: SqlStorageValue;
}

interface CustomModeRow {
  room_id: string;
  id: string;
  name: string;
  guide: string;
  base_kind: PollMode;
  fixed_options: string | null;
  rule_config: string;
  updated_at_ms: number;
  [key: string]: SqlStorageValue;
}

interface RoomRow {
  id: string;
  owner_user_id: string | null;
  owner_email: string | null;
  join_code: string;
  host_id: string;
  admin_nonce: string;
  stage_token: string;
  device_limit: number;
  device_aliases: string;
  shown_result: string | null;
  roster_mode: RosterMode;
  roster_devices: string;
  roster_allow_late: number;
  excluded_see_results: number;
  created_at_ms: number;
  [key: string]: SqlStorageValue;
}

const DEFAULT_ROOM_ID = "default";
const ROSTER_MODES = new Set<RosterMode>(["all", "selected", "exclude"]);
const DEVICE_ID_RE = /^[0-9a-f]{12}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const JOIN_CODE_RE = /^[0-9]{4}$/;
const OTP_CODE_RE = /^[0-9]{6}$/;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
const WS_HELLO_FAIL_WINDOW_MS = 60_000;
const WS_HELLO_MAX_FAILURES = 15;
const ONE_HOUR_MS = 3_600_000;

export class VotingRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private tableExists(tableName: string): boolean {
    const row = this.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", tableName)
      .toArray()[0];
    return Boolean(row);
  }

  private tableColumns(tableName: string): Set<string> {
    if (!this.tableExists(tableName)) return new Set();
    const rows = this.sql.exec<{ name: string }>(`PRAGMA table_info(${tableName})`).toArray();
    return new Set(rows.map((r) => r.name));
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        room_id TEXT UNIQUE NOT NULL,
        created_at_ms INTEGER NOT NULL,
        last_login_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT,
        owner_email TEXT,
        join_code TEXT UNIQUE NOT NULL,
        host_id TEXT UNIQUE NOT NULL,
        admin_nonce TEXT NOT NULL,
        stage_token TEXT UNIQUE NOT NULL,
        device_limit INTEGER NOT NULL DEFAULT ${DEFAULT_DEVICE_LIMIT},
        device_aliases TEXT NOT NULL DEFAULT '{}',
        shown_result TEXT,
        roster_mode TEXT NOT NULL DEFAULT 'all',
        roster_devices TEXT NOT NULL DEFAULT '[]',
        roster_allow_late INTEGER NOT NULL DEFAULT 1,
        excluded_see_results INTEGER NOT NULL DEFAULT 1,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_otps (
        email TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket TEXT PRIMARY KEY,
        timestamps TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_kicks (
        room_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        kicked_code TEXT NOT NULL,
        kicked_at_ms INTEGER NOT NULL,
        PRIMARY KEY (room_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS votes (
        poll_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        choice INTEGER NOT NULL,
        created REAL NOT NULL,
        PRIMARY KEY (poll_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS custom_modes (
        room_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        guide TEXT NOT NULL DEFAULT '',
        base_kind TEXT NOT NULL,
        fixed_options TEXT,
        rule_config TEXT NOT NULL DEFAULT '{}',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (room_id, id)
      );
    `);

    // devices：单租户(id) 幂等迁移为多租户复合主键 (room_id, id)
    if (!this.tableExists("devices")) {
      this.sql.exec(`
        CREATE TABLE devices (
          room_id TEXT NOT NULL,
          id TEXT NOT NULL,
          seen REAL NOT NULL,
          PRIMARY KEY (room_id, id)
        );
      `);
    } else if (!this.tableColumns("devices").has("room_id")) {
      this.sql.exec(`
        ALTER TABLE devices RENAME TO devices_v1;
        CREATE TABLE devices (
          room_id TEXT NOT NULL,
          id TEXT NOT NULL,
          seen REAL NOT NULL,
          PRIMARY KEY (room_id, id)
        );
        INSERT INTO devices (room_id, id, seen) SELECT '${DEFAULT_ROOM_ID}', id, seen FROM devices_v1;
        DROP TABLE devices_v1;
      `);
    }

    // question_library：单租户(id) 幂等迁移为多租户复合主键 (room_id, id) 并补齐 mode_meta
    if (!this.tableExists("question_library")) {
      this.sql.exec(`
        CREATE TABLE question_library (
          room_id TEXT NOT NULL,
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          options TEXT NOT NULL,
          mode TEXT NOT NULL,
          mode_meta TEXT,
          correct_choice INTEGER,
          revision INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (room_id, id)
        );
      `);
    } else if (!this.tableColumns("question_library").has("room_id")) {
      this.sql.exec(`
        ALTER TABLE question_library RENAME TO question_library_v1;
        CREATE TABLE question_library (
          room_id TEXT NOT NULL,
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          options TEXT NOT NULL,
          mode TEXT NOT NULL,
          mode_meta TEXT,
          correct_choice INTEGER,
          revision INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (room_id, id)
        );
        INSERT INTO question_library (room_id, id, title, options, mode, correct_choice, revision, updated_at_ms)
        SELECT '${DEFAULT_ROOM_ID}', id, title, options, mode, correct_choice, revision, updated_at_ms FROM question_library_v1;
        DROP TABLE question_library_v1;
      `);
    } else if (!this.tableColumns("question_library").has("mode_meta")) {
      this.sql.exec(`ALTER TABLE question_library ADD COLUMN mode_meta TEXT;`);
    }

    // rooms：幂等补充参与设备名单配置列
    {
      const roomCols = this.tableColumns("rooms");
      if (!roomCols.has("roster_mode")) {
        this.sql.exec(`ALTER TABLE rooms ADD COLUMN roster_mode TEXT NOT NULL DEFAULT 'all';`);
      }
      if (!roomCols.has("roster_devices")) {
        this.sql.exec(`ALTER TABLE rooms ADD COLUMN roster_devices TEXT NOT NULL DEFAULT '[]';`);
      }
      if (!roomCols.has("roster_allow_late")) {
        this.sql.exec(`ALTER TABLE rooms ADD COLUMN roster_allow_late INTEGER NOT NULL DEFAULT 1;`);
      }
      if (!roomCols.has("excluded_see_results")) {
        this.sql.exec(`ALTER TABLE rooms ADD COLUMN excluded_see_results INTEGER NOT NULL DEFAULT 1;`);
      }
    }

    // polls：增加 room_id、mode_meta 与冻结参与名单字段
    if (!this.tableExists("polls")) {
      this.sql.exec(`
        CREATE TABLE polls (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}',
          title TEXT NOT NULL,
          options TEXT NOT NULL,
          phase TEXT NOT NULL,
          created REAL NOT NULL,
          deadline_at_ms INTEGER,
          batch_id TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'single',
          mode_meta TEXT,
          correct_choice INTEGER,
          history_deleted INTEGER NOT NULL DEFAULT 0,
          roster_mode TEXT NOT NULL DEFAULT 'all',
          roster_devices TEXT NOT NULL DEFAULT '[]',
          roster_allow_late INTEGER NOT NULL DEFAULT 1,
          roster_eligible TEXT,
          excluded_see_results INTEGER NOT NULL DEFAULT 1
        );
      `);
    } else {
      const pollCols = this.tableColumns("polls");
      if (!pollCols.has("room_id")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}';`);
      }
      if (!pollCols.has("mode_meta")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN mode_meta TEXT;`);
      }
      if (!pollCols.has("roster_mode")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN roster_mode TEXT NOT NULL DEFAULT 'all';`);
      }
      if (!pollCols.has("roster_devices")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN roster_devices TEXT NOT NULL DEFAULT '[]';`);
      }
      if (!pollCols.has("roster_allow_late")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN roster_allow_late INTEGER NOT NULL DEFAULT 1;`);
      }
      if (!pollCols.has("roster_eligible")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN roster_eligible TEXT;`);
      }
      if (!pollCols.has("excluded_see_results")) {
        this.sql.exec(`ALTER TABLE polls ADD COLUMN excluded_see_results INTEGER NOT NULL DEFAULT 1;`);
      }
    }

    // poll_reports：增加 room_id 与 roster_summary 字段
    if (!this.tableExists("poll_reports")) {
      this.sql.exec(`
        CREATE TABLE poll_reports (
          batch_id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}',
          title TEXT NOT NULL,
          started_at_ms INTEGER NOT NULL,
          ended_at_ms INTEGER,
          question_count INTEGER NOT NULL,
          participants INTEGER NOT NULL,
          total_votes INTEGER NOT NULL,
          roster_summary TEXT NOT NULL DEFAULT '',
          questions TEXT NOT NULL
        );
      `);
    } else {
      const reportCols = this.tableColumns("poll_reports");
      if (!reportCols.has("room_id")) {
        this.sql.exec(`ALTER TABLE poll_reports ADD COLUMN room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}';`);
      }
      if (!reportCols.has("roster_summary")) {
        this.sql.exec(`ALTER TABLE poll_reports ADD COLUMN roster_summary TEXT NOT NULL DEFAULT '';`);
      }
    }

    // sessions：增加 room_id / user_id / email 字段
    if (!this.tableExists("sessions")) {
      this.sql.exec(`
        CREATE TABLE sessions (
          token_hash TEXT PRIMARY KEY,
          room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}',
          user_id TEXT,
          email TEXT,
          created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
      `);
    } else {
      const cols = this.tableColumns("sessions");
      if (!cols.has("room_id")) {
        this.sql.exec(`ALTER TABLE sessions ADD COLUMN room_id TEXT NOT NULL DEFAULT '${DEFAULT_ROOM_ID}';`);
      }
      if (!cols.has("user_id")) {
        this.sql.exec(`ALTER TABLE sessions ADD COLUMN user_id TEXT;`);
      }
      if (!cols.has("email")) {
        this.sql.exec(`ALTER TABLE sessions ADD COLUMN email TEXT;`);
      }
    }

    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS rooms_by_join_code ON rooms(join_code);
      CREATE INDEX IF NOT EXISTS rooms_by_stage_token ON rooms(stage_token);
      CREATE INDEX IF NOT EXISTS polls_by_batch ON polls(batch_id);
      CREATE INDEX IF NOT EXISTS polls_by_room_batch ON polls(room_id, batch_id);
      CREATE INDEX IF NOT EXISTS polls_open_deadline ON polls(phase, deadline_at_ms);
      CREATE INDEX IF NOT EXISTS poll_reports_by_room ON poll_reports(room_id);
      CREATE INDEX IF NOT EXISTS sessions_by_room ON sessions(room_id);
      CREATE INDEX IF NOT EXISTS custom_modes_by_room ON custom_modes(room_id, updated_at_ms);
    `);

    this.ensureDefaultRoom();
    this.migrateJoinCodesTo4Digits();
  }

  private migrateJoinCodesTo4Digits(): void {
    const legacyRooms = this.sql
      .exec<{ id: string; join_code: string }>("SELECT id, join_code FROM rooms WHERE LENGTH(join_code) != 4")
      .toArray();
    for (const room of legacyRooms) {
      const nextCode = this.allocateUniqueJoinCode();
      this.sql.exec("UPDATE rooms SET join_code = ? WHERE id = ?", nextCode, room.id);
    }
  }

  private getLegacySetting(key: string): string | null {
    const row = this.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)
      .toArray()[0];
    return row ? row.value : null;
  }

  private ensureDefaultRoom(): void {
    const existing = this.getRoom(DEFAULT_ROOM_ID);
    if (existing) return;

    const legacyJoinCode = this.getLegacySetting("join_code");
    const joinCode =
      legacyJoinCode && JOIN_CODE_RE.test(legacyJoinCode) ? legacyJoinCode : this.allocateUniqueJoinCode();
    const hostId = this.getLegacySetting("host_id") || randomHex(8);
    const adminNonce = this.getLegacySetting("admin_nonce") || randomHex(24);
    const stageToken = this.getLegacySetting("stage_token") || randomHex(18);
    const limitRaw = this.getLegacySetting("device_limit");
    const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : DEFAULT_DEVICE_LIMIT;
    const deviceLimit =
      Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= MAX_DEVICE_LIMIT
        ? parsedLimit
        : DEFAULT_DEVICE_LIMIT;
    const deviceAliases = this.getLegacySetting("device_aliases") || "{}";
    const shownResult = this.getLegacySetting("shown_result");

    this.sql.exec(
      `INSERT OR IGNORE INTO rooms (
         id, owner_user_id, owner_email, join_code, host_id, admin_nonce, stage_token,
         device_limit, device_aliases, shown_result, created_at_ms
       ) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      DEFAULT_ROOM_ID,
      joinCode,
      hostId,
      adminNonce,
      stageToken,
      deviceLimit,
      deviceAliases,
      shownResult,
      Date.now(),
    );
  }

  private allocateUniqueJoinCode(): string {
    for (let i = 0; i < 64; i += 1) {
      const code = randomJoinCode();
      const exists = this.sql.exec("SELECT 1 FROM rooms WHERE join_code = ?", code).toArray()[0];
      if (!exists) return code;
    }
    throw new Error("无法分配唯一入场码，请重试");
  }

  private createRoomForUser(userId: string, email: string, now: number): string {
    const roomId = `rm_${randomHex(10)}`;
    const joinCode = this.allocateUniqueJoinCode();
    const hostId = randomHex(8);
    const adminNonce = randomHex(24);
    const stageToken = randomHex(18);
    this.sql.exec(
      `INSERT INTO rooms (
         id, owner_user_id, owner_email, join_code, host_id, admin_nonce, stage_token,
         device_limit, device_aliases, shown_result, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', NULL, ?)`,
      roomId,
      userId,
      email,
      joinCode,
      hostId,
      adminNonce,
      stageToken,
      DEFAULT_DEVICE_LIMIT,
      now,
    );
    return roomId;
  }

  private getRoom(roomId: string): RoomRow | null {
    const row = this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE id = ?", roomId).toArray()[0];
    return row ?? null;
  }

  private requireRoom(roomId: string): RoomRow {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new ValidationError("找不到对应会场，请重新登录", 404);
    }
    return room;
  }

  private parseAliases(raw: string | null): Record<string, string> {
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") result[k] = v;
      }
      return result;
    } catch {
      return {};
    }
  }

  private parseDeviceIdList(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of parsed) {
        if (typeof item === "string" && DEVICE_ID_RE.test(item) && !seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private normalizeRosterMode(raw: unknown): RosterMode {
    if (typeof raw === "string" && ROSTER_MODES.has(raw as RosterMode)) {
      return raw as RosterMode;
    }
    return "all";
  }

  private isDeviceEligibleForBatch(batch: PollRow, deviceId: string): boolean {
    const mode = this.normalizeRosterMode(batch.roster_mode);
    if (mode === "all") return true;
    const listed = new Set(this.parseDeviceIdList(batch.roster_devices));
    if (mode === "selected") {
      return listed.has(deviceId);
    }
    // mode === "exclude"
    if (listed.has(deviceId)) return false;
    if (!batch.roster_allow_late && batch.roster_eligible !== null) {
      const snapshot = new Set(this.parseDeviceIdList(batch.roster_eligible));
      return snapshot.has(deviceId);
    }
    return true;
  }

  private formatRosterSummary(
    mode: RosterMode,
    deviceIds: string[],
    allowLate: boolean,
    eligibleSnapshot: string[] | null,
  ): string {
    if (mode === "all") return "全员参与";
    if (mode === "selected") {
      return `仅选中 ${deviceIds.length} 台参与`;
    }
    if (!allowLate && eligibleSnapshot !== null) {
      return deviceIds.length > 0
        ? `排除 ${deviceIds.length} 台 · 锁定 ${eligibleSnapshot.length} 台参与`
        : `锁定 ${eligibleSnapshot.length} 台参与`;
    }
    return deviceIds.length > 0 ? `排除 ${deviceIds.length} 台（其余参与）` : "全员参与";
  }

  private buildActiveRosterState(
    batch: PollRow,
    allDeviceIds: string[],
    onlineSet: Set<string>,
    readonlyStage: boolean,
  ): ActiveRosterState {
    const mode = this.normalizeRosterMode(batch.roster_mode);
    const deviceIds = this.parseDeviceIdList(batch.roster_devices);
    const allowLate = mode === "all" ? true : mode === "selected" ? false : Boolean(batch.roster_allow_late);
    const excludedSeeResults = batch.excluded_see_results !== 0;
    const eligibleSnapshot = batch.roster_eligible !== null ? this.parseDeviceIdList(batch.roster_eligible) : null;

    let eligibleTotal = 0;
    let eligibleOnline = 0;
    let excludedCount = 0;

    if (mode === "selected" || (mode === "exclude" && !allowLate && eligibleSnapshot !== null)) {
      const frozen = mode === "selected" ? deviceIds : eligibleSnapshot!;
      const frozenSet = new Set(frozen);
      eligibleTotal = frozen.length;
      for (const id of onlineSet) {
        if (frozenSet.has(id)) eligibleOnline += 1;
      }
      for (const id of allDeviceIds) {
        if (!frozenSet.has(id)) excludedCount += 1;
      }
    } else {
      for (const id of allDeviceIds) {
        if (this.isDeviceEligibleForBatch(batch, id)) {
          eligibleTotal += 1;
          if (onlineSet.has(id)) eligibleOnline += 1;
        } else {
          excludedCount += 1;
        }
      }
    }

    return {
      mode,
      locked: batch.phase !== "published",
      device_ids: readonlyStage ? [] : deviceIds,
      allow_late_join: allowLate,
      excluded_see_results: excludedSeeResults,
      eligible_total: eligibleTotal,
      eligible_online: eligibleOnline,
      excluded_count: excludedCount,
      summary: this.formatRosterSummary(mode, deviceIds, allowLate, eligibleSnapshot),
    };
  }

  private parseModeMeta(raw: string | null | undefined): CustomModeSpec | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as CustomModeSpec;
    } catch {
      return null;
    }
  }

  private rowToCustomMode(row: CustomModeRow): CustomMode {
    let fixedOptions: string[] | null = null;
    if (row.fixed_options) {
      try {
        const parsed: unknown = JSON.parse(row.fixed_options);
        if (Array.isArray(parsed)) {
          fixedOptions = parsed.filter((v): v is string => typeof v === "string");
        }
      } catch {
        fixedOptions = null;
      }
    }
    let rule: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.rule_config || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rule = parsed as Record<string, unknown>;
      }
    } catch {
      rule = {};
    }
    const mode: CustomMode = {
      id: row.id,
      name: row.name,
      guide: row.guide || "",
      base_kind: row.base_kind,
      fixed_options: fixedOptions,
      updated_at_ms: row.updated_at_ms,
    };
    if (row.base_kind === "approval") {
      mode.yes_index = typeof rule.yes_index === "number" ? rule.yes_index : 0;
      mode.abstain_index = typeof rule.abstain_index === "number" ? rule.abstain_index : null;
      mode.pass_pct = typeof rule.pass_pct === "number" ? rule.pass_pct : 50;
      mode.pass_op = rule.pass_op === "gte" ? "gte" : "gt";
    } else if (row.base_kind === "rating") {
      mode.weights = Array.isArray(rule.weights)
        ? rule.weights.filter((n): n is number => typeof n === "number")
        : [];
      mode.unit = typeof rule.unit === "string" ? rule.unit : "分";
    }
    return mode;
  }

  private listCustomModes(roomId: string): CustomMode[] {
    const rows = this.sql
      .exec<CustomModeRow>(
        "SELECT * FROM custom_modes WHERE room_id = ? ORDER BY updated_at_ms DESC, rowid DESC",
        roomId,
      )
      .toArray();
    return rows.map((row) => this.rowToCustomMode(row));
  }

  private getCustomMode(roomId: string, modeId: string): CustomMode | null {
    const row = this.sql
      .exec<CustomModeRow>("SELECT * FROM custom_modes WHERE room_id = ? AND id = ?", roomId, modeId)
      .toArray()[0];
    return row ? this.rowToCustomMode(row) : null;
  }

  private readRateBucket(bucket: string, windowMs: number, now: number): number[] {
    const row = this.sql
      .exec<{ timestamps: string }>("SELECT timestamps FROM rate_limits WHERE bucket = ?", bucket)
      .toArray()[0];
    if (!row) return [];
    try {
      const parsed: unknown = JSON.parse(row.timestamps);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((ts): ts is number => typeof ts === "number" && now - ts < windowMs);
    } catch {
      return [];
    }
  }

  private writeRateBucket(bucket: string, timestamps: number[]): void {
    if (timestamps.length === 0) {
      this.sql.exec("DELETE FROM rate_limits WHERE bucket = ?", bucket);
      return;
    }
    this.sql.exec(
      "INSERT INTO rate_limits (bucket, timestamps) VALUES (?, ?) ON CONFLICT(bucket) DO UPDATE SET timestamps = excluded.timestamps",
      bucket,
      JSON.stringify(timestamps),
    );
  }

  private latestBatch(roomId: string): PollRow | null {
    const row = this.sql
      .exec<PollRow>(
        `SELECT * FROM polls
         WHERE room_id = ?
           AND id = (SELECT batch_id FROM polls WHERE room_id = ? ORDER BY rowid DESC LIMIT 1)`,
        roomId,
        roomId,
      )
      .toArray()[0];
    return row ?? null;
  }

  private isDue(poll: PollRow | null, now: number): boolean {
    return (
      poll !== null &&
      poll.phase === "open" &&
      poll.deadline_at_ms !== null &&
      now >= poll.deadline_at_ms
    );
  }

  private countsForPoll(pollId: string, optionCount: number): number[] {
    const counts = new Array<number>(optionCount).fill(0);
    const rows = this.sql
      .exec<{ choice: number; total: number }>(
        "SELECT choice, COUNT(*) AS total FROM votes WHERE poll_id = ? GROUP BY choice",
        pollId,
      )
      .toArray();
    for (const row of rows) {
      if (row.choice >= 0 && row.choice < optionCount) {
        counts[row.choice] = row.total;
      }
    }
    return counts;
  }

  private saveReport(roomId: string, batch: PollRow, endedAtMs: number | null): void {
    const rows = this.sql
      .exec<PollRow>(
        "SELECT * FROM polls WHERE room_id = ? AND batch_id = ? ORDER BY rowid",
        roomId,
        batch.id,
      )
      .toArray();
    const questions: ReportQuestion[] = rows.map((poll) => {
      const options = JSON.parse(poll.options) as string[];
      const counts = this.countsForPoll(poll.id, options.length);
      const total = counts.reduce((sum, n) => sum + n, 0);
      const modeMeta = this.parseModeMeta(poll.mode_meta);
      return {
        id: poll.id,
        title: poll.title,
        options,
        counts,
        total,
        mode: poll.mode,
        ...(modeMeta ? { mode_meta: modeMeta } : {}),
        correct_choice: poll.correct_choice,
        mode_summary: modeSummary(poll.mode, poll.correct_choice, counts, modeMeta),
      };
    });
    const participantRow = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(DISTINCT v.device_id) AS count FROM votes v JOIN polls p ON p.id = v.poll_id WHERE p.room_id = ? AND p.batch_id = ?",
        roomId,
        batch.id,
      )
      .toArray()[0];
    const participants = participantRow ? participantRow.count : 0;
    const totalVotes = questions.reduce((sum, q) => sum + q.total, 0);
    const mode = this.normalizeRosterMode(batch.roster_mode);
    const rosterIds = this.parseDeviceIdList(batch.roster_devices);
    const allowLate = mode === "all" ? true : mode === "selected" ? false : Boolean(batch.roster_allow_late);
    const eligibleSnapshot = batch.roster_eligible !== null ? this.parseDeviceIdList(batch.roster_eligible) : null;
    const rosterSummary = this.formatRosterSummary(mode, rosterIds, allowLate, eligibleSnapshot);
    this.sql.exec(
      `INSERT INTO poll_reports(batch_id, room_id, title, started_at_ms, ended_at_ms, question_count, participants, total_votes, roster_summary, questions)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      batch.id,
      roomId,
      batch.title,
      Math.round(batch.created * 1000),
      endedAtMs,
      questions.length,
      participants,
      totalVotes,
      rosterSummary,
      JSON.stringify(questions),
    );
  }

  private finishBatch(roomId: string, poll: PollRow, phase: PollPhase, endedAtMs: number): void {
    this.sql.exec("UPDATE polls SET phase = ? WHERE room_id = ? AND batch_id = ?", phase, roomId, poll.id);
    if (poll.phase === "open") {
      this.saveReport(roomId, poll, endedAtMs);
    }
  }

  private ensureUpToDate(roomId: string, now = Date.now()): { batch: PollRow | null; autoClosed: boolean } {
    let autoClosed = false;
    const batch = this.ctx.storage.transactionSync(() => {
      const latest = this.latestBatch(roomId);
      if (this.isDue(latest, now) && latest) {
        this.finishBatch(roomId, latest, "closed", latest.deadline_at_ms!);
        autoClosed = true;
        return this.latestBatch(roomId);
      }
      return latest;
    });
    return { batch, autoClosed };
  }

  private async syncDeadlineAlarm(): Promise<void> {
    const row = this.sql
      .exec<{ next_deadline: number | null }>(
        "SELECT MIN(deadline_at_ms) AS next_deadline FROM polls WHERE phase = 'open' AND deadline_at_ms IS NOT NULL",
      )
      .toArray()[0];
    const nextDeadline = row?.next_deadline ?? null;
    if (nextDeadline !== null) {
      await this.ctx.storage.setAlarm(nextDeadline);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private buildHostPollItem(poll: PollRow, now: number): PollItemHost {
    const options = JSON.parse(poll.options) as string[];
    const counts = this.countsForPoll(poll.id, options.length);
    const total = counts.reduce((sum, n) => sum + n, 0);
    const modeMeta = this.parseModeMeta(poll.mode_meta);
    const item: PollItemHost = {
      id: poll.id,
      title: poll.title,
      options,
      phase: poll.phase,
      my_choice: -1,
      counts,
      total,
      mode: poll.mode,
      ...(modeMeta ? { mode_meta: modeMeta } : {}),
      correct_choice: poll.correct_choice,
      mode_summary: modeSummary(poll.mode, poll.correct_choice, counts, modeMeta),
    };
    if (poll.deadline_at_ms !== null) {
      item.deadline_at_ms = poll.deadline_at_ms;
      if (poll.phase === "open") {
        item.remaining_ms = Math.max(0, poll.deadline_at_ms - now);
      }
    }
    return item;
  }

  private buildDeviceSnapshot(
    roomId: string,
    deviceId: string,
    viewedId: string | null,
    now = Date.now(),
  ): DeviceSnapshot {
    const { batch } = this.ensureUpToDate(roomId, now);
    const state: DeviceSnapshot = { v: 1, type: "state", poll: null };
    if (!batch) return state;

    const eligible = this.isDeviceEligibleForBatch(batch, deviceId);
    const published = batch.phase === "published";
    if (!eligible) {
      if (!published || batch.excluded_see_results === 0) {
        state.standby_reason = "excluded";
        return state;
      }
      state.standby_reason = "observer";
    }

    const rows = this.sql
      .exec<PollRow>("SELECT * FROM polls WHERE room_id = ? AND batch_id = ? ORDER BY rowid", roomId, batch.id)
      .toArray();
    if (rows.length === 0) return state;

    const room = this.getRoom(roomId);
    let shown: string | null = null;
    if (published && rows.length > 1) {
      const savedShown = room?.shown_result ?? null;
      shown = savedShown && rows.some((p) => p.id === savedShown) ? savedShown : batch.id;
    }

    const mineRows = this.sql
      .exec<{ poll_id: string; choice: number }>(
        "SELECT v.poll_id, v.choice FROM votes v JOIN polls p ON p.id = v.poll_id WHERE p.room_id = ? AND p.batch_id = ? AND v.device_id = ?",
        roomId,
        batch.id,
        deviceId,
      )
      .toArray();
    const mine = new Map<string, number>();
    for (const r of mineRows) {
      mine.set(r.poll_id, r.choice);
    }

    const ids = rows.map((p) => p.id);
    let index: number;
    if (published) {
      const resultId = viewedId && ids.includes(viewedId) ? viewedId : shown;
      index = resultId ? Math.max(0, ids.indexOf(resultId)) : 0;
    } else {
      const firstUnanswered = ids.findIndex((id) => !mine.has(id));
      index = firstUnanswered >= 0 ? firstUnanswered : rows.length - 1;
    }

    const poll = rows[index];
    const options = JSON.parse(poll.options) as string[];
    const item: PollItemDevice = {
      id: poll.id,
      title: poll.title,
      options,
      phase: poll.phase,
      my_choice: mine.get(poll.id) ?? -1,
    };
    if (poll.deadline_at_ms !== null) {
      item.deadline_at_ms = poll.deadline_at_ms;
      if (poll.phase === "open") {
        item.remaining_ms = Math.max(0, poll.deadline_at_ms - now);
      }
    }
    if (published) {
      const counts = this.countsForPoll(poll.id, options.length);
      item.counts = counts;
      item.total = counts.reduce((sum, n) => sum + n, 0);
    }
    if (rows.length > 1) {
      item.batch = {
        index: index + 1,
        count: rows.length,
        answered: mine.size,
      };
      if (published) {
        item.batch.next = ids[(index + 1) % rows.length];
        item.batch.prev = ids[(index - 1 + rows.length) % rows.length];
      }
    }
    state.poll = item;
    return state;
  }

  private getAttachment(ws: WebSocket): SocketAttachment {
    const att = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
    if (att) {
      return {
        roomId: att.roomId ?? (att.authed ? DEFAULT_ROOM_ID : null),
        deviceId: att.deviceId ?? null,
        viewedId: att.viewedId ?? null,
        authed: Boolean(att.authed),
        connectedAtMs: att.connectedAtMs ?? Date.now(),
        recentMs: Array.isArray(att.recentMs) ? att.recentMs : [],
        clientIp: typeof att.clientIp === "string" ? att.clientIp : "unknown",
      };
    }
    return {
      roomId: null,
      deviceId: null,
      viewedId: null,
      authed: false,
      connectedAtMs: Date.now(),
      recentMs: [],
      clientIp: "unknown",
    };
  }

  private setAttachment(ws: WebSocket, att: SocketAttachment): void {
    ws.serializeAttachment(att);
  }

  private onlineDeviceSet(roomId: string): Set<string> {
    const online = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att.authed && att.deviceId && att.roomId === roomId) {
        online.add(att.deviceId);
      }
    }
    return online;
  }

  private clearRoomViewed(roomId: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att.roomId === roomId && att.viewedId !== null) {
        att.viewedId = null;
        this.setAttachment(ws, att);
      }
    }
  }

  private sendDeviceState(ws: WebSocket, att: SocketAttachment, extra?: { join_code?: string }): boolean {
    if (!att.authed || !att.deviceId || !att.roomId) return false;
    try {
      const snapshot = this.buildDeviceSnapshot(att.roomId, att.deviceId, att.viewedId);
      if (extra?.join_code) {
        snapshot.join_code = extra.join_code;
      }
      ws.send(JSON.stringify(snapshot));
      return true;
    } catch {
      try {
        ws.close(1011, "send failed");
      } catch {
        // ignore already closed socket
      }
      return false;
    }
  }

  private broadcastToRoom(roomId: string): { sent: number; eligibleSent: number } {
    let sent = 0;
    let eligibleSent = 0;
    const latest = this.latestBatch(roomId);
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att.authed && att.deviceId && att.roomId === roomId) {
        if (this.sendDeviceState(ws, att)) {
          sent += 1;
          if (!latest || this.isDeviceEligibleForBatch(latest, att.deviceId)) {
            eligibleSent += 1;
          }
        }
      }
    }
    return { sent, eligibleSent };
  }

  // ==================== Alarm（多房间定时截止调度） ====================

  async alarm(): Promise<void> {
    const now = Date.now();
    const dueRooms = this.sql
      .exec<{ room_id: string }>(
        "SELECT DISTINCT room_id FROM polls WHERE phase = 'open' AND deadline_at_ms IS NOT NULL AND deadline_at_ms <= ?",
        now,
      )
      .toArray();
    for (const row of dueRooms) {
      const { autoClosed } = this.ensureUpToDate(row.room_id, now);
      if (autoClosed) {
        this.broadcastToRoom(row.room_id);
      }
    }
    await this.syncDeadlineAlarm();
  }

  // ==================== WebSocket Hibernation 入口 ====================

  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }
    const clientIp =
      request.headers.get("CF-Connecting-IP")?.trim() ||
      request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "unknown";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.setAttachment(server, {
      roomId: null,
      deviceId: null,
      viewedId: null,
      authed: false,
      connectedAtMs: Date.now(),
      recentMs: [],
      clientIp: clientIp.slice(0, 64),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.getAttachment(ws);
    if (typeof message !== "string") {
      if (!att.authed) {
        this.sendWsErrorAndClose(ws, "请先登记设备");
      }
      return;
    }
    if (new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES) {
      this.sendWsErrorAndClose(ws, "消息超出长度限制");
      return;
    }

    let data: unknown;
    try {
      data = JSON.parse(message);
    } catch {
      if (!att.authed) {
        this.sendWsErrorAndClose(ws, "协议版本或握手无效");
      } else {
        this.sendWsError(ws, att, "协议无效");
      }
      return;
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      if (!att.authed) {
        this.sendWsErrorAndClose(ws, "协议版本或握手无效");
      } else {
        this.sendWsError(ws, att, "协议无效");
      }
      return;
    }
    const payload = data as Record<string, unknown>;

    if (!att.authed || !att.roomId) {
      await this.handleDeviceHello(ws, att, payload);
      return;
    }

    const now = Date.now();
    att.recentMs = att.recentMs.filter((ts) => now - ts < 1000);
    if (att.recentMs.length >= 8) {
      this.sendWsErrorAndClose(ws, "消息过于频繁");
      return;
    }
    att.recentMs.push(now);
    this.setAttachment(ws, att);

    const roomId = att.roomId;
    try {
      if (payload.v !== 1) {
        throw new ValidationError("协议无效");
      }
      const type = payload.type;
      if (type === "vote") {
        const autoClosed = this.recordVote(roomId, att.deviceId!, payload.poll_id, payload.choice);
        if (autoClosed) {
          this.broadcastToRoom(roomId);
          await this.syncDeadlineAlarm();
        } else {
          this.sendDeviceState(ws, att);
        }
      } else if (type === "view") {
        const requested = payload.poll_id;
        if (typeof requested !== "string" || !HEX16_RE.test(requested)) {
          throw new ValidationError("题目编号无效");
        }
        const { batch } = this.ensureUpToDate(roomId);
        if (
          !batch ||
          batch.phase !== "published" ||
          !this.sql
            .exec("SELECT 1 FROM polls WHERE room_id = ? AND id = ? AND batch_id = ?", roomId, requested, batch.id)
            .toArray()[0]
        ) {
          throw new ValidationError("请等待主持人公布本组结果");
        }
        if (!this.isDeviceEligibleForBatch(batch, att.deviceId!) && batch.excluded_see_results === 0) {
          throw new ValidationError("本轮未安排此设备查看结果");
        }
        att.viewedId = requested;
        this.setAttachment(ws, att);
        this.sendDeviceState(ws, att);
      } else if (type === "sync") {
        const { autoClosed } = this.ensureUpToDate(roomId);
        if (autoClosed) {
          this.broadcastToRoom(roomId);
          await this.syncDeadlineAlarm();
        } else {
          this.sendDeviceState(ws, att);
        }
      } else {
        throw new ValidationError("消息类型无效");
      }
    } catch (err) {
      const text = err instanceof ValidationError ? err.message : "记录写入失败，请稍后重试";
      this.sendWsError(ws, att, text);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "socket error");
    } catch {
      // already closed
    }
  }

  private sendWsError(ws: WebSocket, att: SocketAttachment, message: string): void {
    try {
      ws.send(JSON.stringify({ v: 1, type: "error", message }));
      this.sendDeviceState(ws, att);
    } catch {
      try {
        ws.close(1011, "error send failed");
      } catch {
        // ignore
      }
    }
  }

  private sendWsErrorAndClose(ws: WebSocket, message: string): void {
    try {
      ws.send(JSON.stringify({ v: 1, type: "error", message }));
    } catch {
      // ignore
    }
    try {
      ws.close(1008, message);
    } catch {
      // ignore
    }
  }

  private async handleDeviceHello(
    ws: WebSocket,
    att: SocketAttachment,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      if (payload.v !== 1 || payload.type !== "hello") {
        throw new ValidationError("协议版本或握手无效");
      }
      if (payload.open_join === true) {
        throw new ValidationError("云端模式请使用入场码");
      }
      const now = Date.now();
      const failBucket = `ws:fail:${att.clientIp || "unknown"}`;
      const failures = this.readRateBucket(failBucket, WS_HELLO_FAIL_WINDOW_MS, now);
      if (failures.length >= WS_HELLO_MAX_FAILURES) {
        throw new ValidationError("尝试过于频繁，请稍后再试");
      }
      const code = payload.code;
      if (typeof code !== "string" || !JOIN_CODE_RE.test(code)) {
        failures.push(now);
        this.writeRateBucket(failBucket, failures);
        throw new ValidationError("入场码错误，长按确定可切换");
      }
      const room = this.sql
        .exec<RoomRow>("SELECT * FROM rooms WHERE join_code = ?", code)
        .toArray()[0];
      if (!room || !(await timingSafeEqualStrings(code, room.join_code))) {
        failures.push(now);
        this.writeRateBucket(failBucket, failures);
        throw new ValidationError("入场码错误，长按确定可切换");
      }
      const candidate = payload.device_id;
      if (typeof candidate !== "string" || !DEVICE_ID_RE.test(candidate)) {
        throw new ValidationError("设备编号无效");
      }

      // 拦截已被本场移出的设备使用原入场码自动重连（更换新入场码后自动解除，不计入同 IP 错码限流）
      const kickRow = this.sql
        .exec<{ kicked_code: string }>(
          "SELECT kicked_code FROM room_kicks WHERE room_id = ? AND device_id = ?",
          room.id,
          candidate,
        )
        .toArray()[0];
      if (kickRow) {
        if (kickRow.kicked_code === room.join_code) {
          throw new ValidationError("已被移出会场，长按确定可换码");
        }
        this.sql.exec("DELETE FROM room_kicks WHERE room_id = ? AND device_id = ?", room.id, candidate);
      }

      this.registerDevice(room.id, candidate);

      // 同一台实体投票器重连或切换会场时，温和接管旧连接
      for (const existing of this.ctx.getWebSockets()) {
        if (existing === ws) continue;
        const other = this.getAttachment(existing);
        if (other.authed && other.deviceId === candidate) {
          other.authed = false;
          other.roomId = null;
          other.deviceId = null;
          this.setAttachment(existing, other);
          try {
            existing.close(1000, "replaced by reconnect");
          } catch {
            // ignore
          }
        }
      }

      att.authed = true;
      att.roomId = room.id;
      att.deviceId = candidate;
      att.viewedId = null;
      this.setAttachment(ws, att);

      const { autoClosed } = this.ensureUpToDate(room.id);
      if (autoClosed) {
        this.broadcastToRoom(room.id);
        await this.syncDeadlineAlarm();
      } else {
        this.sendDeviceState(ws, att);
      }
    } catch (err) {
      const msg = err instanceof ValidationError ? err.message : "登记存储失败，请联系主持人";
      this.sendWsErrorAndClose(ws, msg);
    }
  }

  private registerDevice(roomId: string, deviceId: string): void {
    if (!DEVICE_ID_RE.test(deviceId)) {
      throw new ValidationError("设备编号无效");
    }
    this.ctx.storage.transactionSync(() => {
      const room = this.requireRoom(roomId);
      const existing = this.sql
        .exec("SELECT 1 FROM devices WHERE room_id = ? AND id = ?", roomId, deviceId)
        .toArray()[0];
      if (!existing) {
        const countRow = this.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM devices WHERE room_id = ?", roomId)
          .toArray()[0];
        if ((countRow?.count ?? 0) >= room.device_limit) {
          throw new ValidationError(`本场设备已满，最多登记 ${room.device_limit} 台`);
        }
      }
      this.sql.exec(
        "INSERT INTO devices (room_id, id, seen) VALUES (?, ?, ?) ON CONFLICT(room_id, id) DO UPDATE SET seen = excluded.seen",
        roomId,
        deviceId,
        Date.now() / 1000,
      );
    });
  }

  private recordVote(roomId: string, deviceId: string, pollId: unknown, choice: unknown): boolean {
    const now = Date.now();
    const { batch, autoClosed } = this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      let poll: PollRow | null = null;
      if (batch && typeof pollId === "string") {
        poll =
          this.sql
            .exec<PollRow>(
              "SELECT * FROM polls WHERE room_id = ? AND batch_id = ? AND id = ?",
              roomId,
              batch.id,
              pollId,
            )
            .toArray()[0] ?? null;
      }
      if (!poll || !batch) {
        throw new ValidationError("题目已变更，本次提交未计票");
      }
      if (!this.isDeviceEligibleForBatch(batch, deviceId)) {
        throw new ValidationError("本轮未安排此设备参与，未计票");
      }
      const old = this.sql
        .exec<{ choice: number }>(
          "SELECT choice FROM votes WHERE poll_id = ? AND device_id = ?",
          poll.id,
          deviceId,
        )
        .toArray()[0];
      if (old) {
        if (!isStrictInt(choice) || choice !== old.choice) {
          throw new ValidationError("本机已投票，首次选择已锁定");
        }
        return;
      }
      if (poll.phase !== "open") {
        throw new ValidationError("投票已截止，本次提交未计票");
      }
      const options = JSON.parse(poll.options) as string[];
      if (!isStrictInt(choice) || choice < 0 || choice >= options.length) {
        throw new ValidationError("选项编号无效");
      }
      const firstUnanswered = this.sql
        .exec<{ id: string }>(
          `SELECT p.id FROM polls p WHERE p.room_id = ? AND p.batch_id = ? AND NOT EXISTS
           (SELECT 1 FROM votes v WHERE v.poll_id = p.id AND v.device_id = ?)
           ORDER BY p.rowid LIMIT 1`,
          roomId,
          batch!.id,
          deviceId,
        )
        .toArray()[0];
      if (!firstUnanswered || firstUnanswered.id !== poll.id) {
        throw new ValidationError("请先完成上一题，本次提交未计票");
      }
      this.sql.exec(
        "INSERT INTO votes (poll_id, device_id, choice, created) VALUES (?, ?, ?, ?)",
        poll.id,
        deviceId,
        choice,
        now / 1000,
      );
    });
    return autoClosed;
  }

  // ==================== 邮箱 OTP 与密码会话 RPC ====================

  async issueEmailOtp(
    rawEmail: string,
    clientIp: string,
  ): Promise<
    | { ok: true; email: string; code: string; issuedAtMs: number; expiresInSeconds: number; cooldownSeconds: number }
    | { ok: false; status: number; error: string; retryAfterSeconds?: number }
  > {
    let email: string;
    try {
      email = normalizeEmail(rawEmail);
    } catch (err) {
      return { ok: false, status: 400, error: err instanceof Error ? err.message : "邮箱格式无效" };
    }

    const code = randomOtpCode();
    const salt = randomHex(16);
    const codeHash = await sha256Hex(`${email}:${code}:${salt}`);
    const now = Date.now();
    const ipKey = `otp:ip:${(clientIp || "unknown").slice(0, 64)}`;
    const emailKey = `otp:email:${email}`;

    return this.ctx.storage.transactionSync(() => {
      const emailTimes = this.readRateBucket(emailKey, ONE_HOUR_MS, now);
      const latestEmailTs = emailTimes[emailTimes.length - 1];
      if (latestEmailTs !== undefined && now - latestEmailTs < OTP_COOLDOWN_MS) {
        const retryAfterSeconds = Math.max(1, Math.ceil((OTP_COOLDOWN_MS - (now - latestEmailTs)) / 1000));
        return {
          ok: false,
          status: 429,
          error: `发送过于频繁，请 ${retryAfterSeconds} 秒后再试`,
          retryAfterSeconds,
        };
      }
      if (emailTimes.length >= OTP_HOURLY_EMAIL_LIMIT) {
        return {
          ok: false,
          status: 429,
          error: "该邮箱本小时获取验证码次数已达上限，请稍后再试",
          retryAfterSeconds: 600,
        };
      }

      const ipTimes = this.readRateBucket(ipKey, ONE_HOUR_MS, now);
      if (ipTimes.length >= OTP_HOURLY_IP_LIMIT) {
        return {
          ok: false,
          status: 429,
          error: "当前网络请求过于频繁，请稍后再试",
          retryAfterSeconds: 600,
        };
      }

      emailTimes.push(now);
      ipTimes.push(now);
      this.writeRateBucket(emailKey, emailTimes);
      this.writeRateBucket(ipKey, ipTimes);

      this.sql.exec("DELETE FROM email_otps WHERE expires_at_ms <= ?", now);
      this.sql.exec(
        `INSERT INTO email_otps (email, code_hash, salt, created_at_ms, expires_at_ms, attempts)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(email) DO UPDATE SET
           code_hash = excluded.code_hash,
           salt = excluded.salt,
           created_at_ms = excluded.created_at_ms,
           expires_at_ms = excluded.expires_at_ms,
           attempts = 0`,
        email,
        codeHash,
        salt,
        now,
        now + OTP_TTL_MS,
      );

      return {
        ok: true,
        email,
        code,
        issuedAtMs: now,
        expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
        cooldownSeconds: Math.floor(OTP_COOLDOWN_MS / 1000),
      };
    });
  }

  async rollbackEmailOtp(email: string, issuedAtMs: number): Promise<void> {
    const emailKey = `otp:email:${email}`;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM email_otps WHERE email = ? AND created_at_ms = ?", email, issuedAtMs);
      const emailTimes = this.readRateBucket(emailKey, ONE_HOUR_MS, now).filter((ts) => ts !== issuedAtMs);
      this.writeRateBucket(emailKey, emailTimes);
    });
  }

  async verifyEmailOtp(
    rawEmail: string,
    providedCode: string,
  ): Promise<
    | { ok: true; token: string; email: string; roomId: string }
    | { ok: false; status: number; error: string }
  > {
    let email: string;
    try {
      email = normalizeEmail(rawEmail);
    } catch (err) {
      return { ok: false, status: 400, error: err instanceof Error ? err.message : "邮箱格式无效" };
    }

    const code = providedCode.trim();
    if (!OTP_CODE_RE.test(code)) {
      return { ok: false, status: 400, error: "请输入 6 位数字验证码" };
    }

    const now = Date.now();
    const record = this.sql
      .exec<{ code_hash: string; salt: string; expires_at_ms: number; attempts: number }>(
        "SELECT code_hash, salt, expires_at_ms, attempts FROM email_otps WHERE email = ?",
        email,
      )
      .toArray()[0];

    if (!record || record.expires_at_ms <= now) {
      if (record) {
        this.sql.exec("DELETE FROM email_otps WHERE email = ?", email);
      }
      return { ok: false, status: 401, error: "验证码不存在或已过期，请重新获取" };
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      this.sql.exec("DELETE FROM email_otps WHERE email = ?", email);
      return { ok: false, status: 429, error: "验证码错误次数过多，请重新获取" };
    }

    const candidateHash = await sha256Hex(`${email}:${code}:${record.salt}`);
    const matched = await timingSafeEqualStrings(candidateHash, record.code_hash);
    if (!matched) {
      const nextAttempts = record.attempts + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        this.sql.exec("DELETE FROM email_otps WHERE email = ?", email);
        return { ok: false, status: 401, error: "验证码错误次数过多，请重新获取" };
      }
      this.sql.exec("UPDATE email_otps SET attempts = ? WHERE email = ?", nextAttempts, email);
      const remaining = OTP_MAX_ATTEMPTS - nextAttempts;
      return { ok: false, status: 401, error: `验证码错误，还可尝试 ${remaining} 次` };
    }

    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);

    let roomId: string;
    try {
      roomId = this.ctx.storage.transactionSync(() => {
        // 二次确认未被并发请求消费
        const stillThere = this.sql
          .exec<{ code_hash: string }>("SELECT code_hash FROM email_otps WHERE email = ?", email)
          .toArray()[0];
        if (!stillThere || stillThere.code_hash !== record.code_hash) {
          throw new ValidationError("验证码已使用或失效，请重新获取", 401);
        }
        this.sql.exec("DELETE FROM email_otps WHERE email = ?", email);

        const user = this.sql
          .exec<{ id: string; room_id: string }>("SELECT id, room_id FROM users WHERE email = ?", email)
          .toArray()[0];
        let userId: string;
        let targetRoomId: string;
        if (user) {
          userId = user.id;
          targetRoomId = user.room_id;
          this.sql.exec("UPDATE users SET last_login_at_ms = ? WHERE id = ?", now, userId);
          if (!this.getRoom(targetRoomId)) {
            targetRoomId = this.createRoomForUser(userId, email, now);
            this.sql.exec("UPDATE users SET room_id = ? WHERE id = ?", targetRoomId, userId);
          }
        } else {
          userId = `usr_${randomHex(10)}`;
          targetRoomId = this.createRoomForUser(userId, email, now);
          this.sql.exec(
            "INSERT INTO users (id, email, room_id, created_at_ms, last_login_at_ms) VALUES (?, ?, ?, ?, ?)",
            userId,
            email,
            targetRoomId,
            now,
            now,
          );
        }

        this.sql.exec("DELETE FROM sessions WHERE expires_at_ms <= ?", now);
        this.sql.exec(
          "INSERT INTO sessions (token_hash, room_id, user_id, email, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
          tokenHash,
          targetRoomId,
          userId,
          email,
          now,
          now + SESSION_TTL_MS,
        );
        return targetRoomId;
      });
    } catch (err) {
      if (err instanceof ValidationError) {
        return { ok: false, status: err.status, error: err.message };
      }
      throw err;
    }

    return { ok: true, token, email, roomId };
  }

  async login(
    providedPassword: string,
    expectedPassword: string,
  ): Promise<{ ok: true; token: string } | { ok: false; status: number; error: string }> {
    const now = Date.now();
    const bucket = "login:password";
    const failures = this.readRateBucket(bucket, LOGIN_WINDOW_MS, now);
    if (failures.length >= LOGIN_MAX_FAILURES) {
      return { ok: false, status: 429, error: "尝试次数过多，请 1 分钟后再试" };
    }
    const matched = await timingSafeEqualStrings(providedPassword, expectedPassword);
    if (!matched) {
      failures.push(now);
      this.writeRateBucket(bucket, failures);
      return { ok: false, status: 401, error: "管理密码错误" };
    }
    this.writeRateBucket(bucket, []);
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    this.ctx.storage.transactionSync(() => {
      this.ensureDefaultRoom();
      this.sql.exec("DELETE FROM sessions WHERE expires_at_ms <= ?", now);
      this.sql.exec(
        "INSERT INTO sessions (token_hash, room_id, user_id, email, created_at_ms, expires_at_ms) VALUES (?, ?, NULL, NULL, ?, ?)",
        tokenHash,
        DEFAULT_ROOM_ID,
        now,
        now + SESSION_TTL_MS,
      );
    });
    return { ok: true, token };
  }

  async resolveSession(token: string | null): Promise<SessionContext | null> {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    const row = this.sql
      .exec<{ room_id: string; user_id: string | null; email: string | null; expires_at_ms: number }>(
        "SELECT room_id, user_id, email, expires_at_ms FROM sessions WHERE token_hash = ?",
        tokenHash,
      )
      .toArray()[0];
    if (!row || row.expires_at_ms <= now) {
      if (row) {
        this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
      }
      return null;
    }
    if (!this.getRoom(row.room_id)) {
      return null;
    }
    return {
      roomId: row.room_id,
      userId: row.user_id,
      email: row.email,
      authType: row.email ? "email" : "password",
    };
  }

  async logout(token: string | null): Promise<void> {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return;
    const tokenHash = await sha256Hex(token);
    this.sql.exec("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  async resolveStageToken(token: string | null): Promise<string | null> {
    if (!token || !/^[0-9a-f]{36}$/.test(token)) return null;
    const room = this.sql
      .exec<{ id: string; stage_token: string }>("SELECT id, stage_token FROM rooms WHERE stage_token = ?", token)
      .toArray()[0];
    if (!room) return null;
    const matched = await timingSafeEqualStrings(token, room.stage_token);
    return matched ? room.id : null;
  }

  async verifyNonce(roomId: string, provided: string | null): Promise<boolean> {
    if (!provided) return false;
    const room = this.getRoom(roomId);
    if (!room) return false;
    return timingSafeEqualStrings(provided, room.admin_nonce);
  }

  // ==================== 主持台查询 RPC（严格按 roomId 隔离） ====================

  async getHostState(roomId: string, wsUrl: string, readonlyStage: boolean): Promise<HostStateResponse> {
    const room = this.requireRoom(roomId);
    const now = Date.now();
    const { batch, autoClosed } = this.ensureUpToDate(roomId, now);
    if (autoClosed) {
      this.broadcastToRoom(roomId);
      await this.syncDeadlineAlarm();
    }

    let pollItem: PollItemHost | null = null;
    let batchState: HostStateResponse["batch"] | undefined;
    let questionCount = 1;

    if (batch) {
      const rows = this.sql
        .exec<PollRow>("SELECT * FROM polls WHERE room_id = ? AND batch_id = ? ORDER BY rowid", roomId, batch.id)
        .toArray();
      const items = rows.map((row) => this.buildHostPollItem(row, now));
      pollItem = items[0] ?? null;
      questionCount = items.length || 1;
      if (items.length > 1) {
        const published = batch.phase === "published";
        let shown: string | null = null;
        if (published) {
          const saved = room.shown_result;
          shown = saved && rows.some((p) => p.id === saved) ? saved : batch.id;
        }
        batchState = { id: batch.id, polls: items, shown_result: shown };
      }
    }

    const latestReportRow = this.sql
      .exec<{ batch_id: string }>(
        "SELECT batch_id FROM poll_reports WHERE room_id = ? ORDER BY rowid DESC LIMIT 1",
        roomId,
      )
      .toArray()[0];
    const historyCountRow = this.sql
      .exec<{ count: number }>("SELECT COUNT(*) AS count FROM poll_reports WHERE room_id = ?", roomId)
      .toArray()[0];

    const currentId = pollItem?.id ?? "";
    const answeredRows = currentId
      ? this.sql
          .exec<{ device_id: string; count: number }>(
            "SELECT v.device_id, COUNT(*) AS count FROM votes v JOIN polls p ON p.id = v.poll_id WHERE p.room_id = ? AND p.batch_id = ? GROUP BY v.device_id",
            roomId,
            currentId,
          )
          .toArray()
      : [];
    const answered = new Map<string, number>();
    for (const r of answeredRows) {
      answered.set(r.device_id, r.count);
    }

    const onlineSet = this.onlineDeviceSet(roomId);
    const aliases = this.parseAliases(room.device_aliases);
    const deviceRows = this.sql
      .exec<{ id: string }>("SELECT id FROM devices WHERE room_id = ? ORDER BY id", roomId)
      .toArray();
    const allDeviceIds = deviceRows.map((r) => r.id);
    const registeredSet = new Set(allDeviceIds);

    const roomRosterMode = this.normalizeRosterMode(room.roster_mode);
    const roomRosterIds = this.parseDeviceIdList(room.roster_devices).filter((id) => registeredSet.has(id));
    const roomRosterSet = new Set(roomRosterIds);
    const roomAllowLate = roomRosterMode === "all" ? true : roomRosterMode === "selected" ? false : Boolean(room.roster_allow_late);
    const roomExcludedSeeResults = room.excluded_see_results !== 0;

    const roster: RosterConfig = {
      mode: roomRosterMode,
      device_ids: readonlyStage ? [] : roomRosterIds,
      allow_late_join: roomAllowLate,
      excluded_see_results: roomExcludedSeeResults,
    };

    const activeRoster = batch
      ? this.buildActiveRosterState(batch, allDeviceIds, onlineSet, readonlyStage)
      : null;
    const isRoundLocked = Boolean(batch && batch.phase !== "published");

    const devices: DeviceStatus[] = deviceRows.map((row) => {
      const count = answered.get(row.id) ?? 0;
      const activeEligible = batch ? this.isDeviceEligibleForBatch(batch, row.id) : null;
      const nextEligible =
        roomRosterMode === "all"
          ? true
          : roomRosterMode === "selected"
            ? roomRosterSet.has(row.id)
            : !roomRosterSet.has(row.id);
      return {
        id: row.id,
        online: onlineSet.has(row.id),
        answered: count,
        voted: count === questionCount,
        alias: readonlyStage ? "" : (aliases[row.id] ?? ""),
        eligible: isRoundLocked ? Boolean(activeEligible) : nextEligible,
        active_eligible: activeEligible,
      };
    });

    const response: HostStateResponse = {
      v: 1,
      type: "state",
      server_now_ms: now,
      poll: pollItem,
      ...(batchState ? { batch: batchState } : {}),
      latest_report: latestReportRow ? latestReportRow.batch_id : null,
      join_code: room.join_code,
      max_devices: room.device_limit,
      device_limit_max: MAX_DEVICE_LIMIT,
      addresses: [wsUrl],
      port: 443,
      host_id: room.host_id,
      discovery_available: false,
      max_batch_polls: MAX_BATCH_POLLS,
      supports_append: true,
      supports_modes: true,
      supports_question_library: true,
      supports_history_delete: true,
      supports_open_join: false,
      supports_rotate_join_code: true,
      supports_roster: true,
      supports_custom_modes: true,
      open_join_remaining_ms: 0,
      open_join_until_ms: null,
      history_count: historyCountRow ? historyCountRow.count : 0,
      devices,
      roster,
      active_roster: activeRoster,
      custom_modes: readonlyStage ? [] : this.listCustomModes(roomId),
      cloud_mode: true,
      readonly_stage: readonlyStage,
      ws_url: wsUrl,
    };

    if (!readonlyStage) {
      response.nonce = room.admin_nonce;
      response.stage_share_path = `/?view=stage&stage_token=${encodeURIComponent(room.stage_token)}`;
      response.user_email = room.owner_email;
    }

    return response;
  }

  async getQuestionLibrary(roomId: string): Promise<{ questions: LibraryQuestion[] }> {
    const rows = this.sql
      .exec<{
        id: string;
        title: string;
        options: string;
        mode: PollMode;
        mode_meta: string | null;
        correct_choice: number | null;
        revision: number;
      }>(
        "SELECT id, title, options, mode, mode_meta, correct_choice, revision FROM question_library WHERE room_id = ? ORDER BY updated_at_ms DESC, rowid DESC",
        roomId,
      )
      .toArray();
    return {
      questions: rows.map((row) => {
        const modeMeta = this.parseModeMeta(row.mode_meta);
        return {
          id: row.id,
          title: row.title,
          options: JSON.parse(row.options) as string[],
          mode: row.mode,
          ...(modeMeta ? { mode_meta: modeMeta } : {}),
          correct_choice: row.correct_choice,
          revision: row.revision,
        };
      }),
    };
  }

  async getHistory(
    roomId: string,
    before: number | null,
  ): Promise<{ reports: PollReportSummary[]; next_before: number | null }> {
    const baseQuery = `SELECT rowid AS cursor, batch_id AS id, title, started_at_ms, ended_at_ms,
                              question_count, participants, total_votes, roster_summary FROM poll_reports`;
    const rows =
      before !== null
        ? this.sql
            .exec<PollReportSummary & { [key: string]: SqlStorageValue }>(
              `${baseQuery} WHERE room_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 21`,
              roomId,
              before,
            )
            .toArray()
        : this.sql
            .exec<PollReportSummary & { [key: string]: SqlStorageValue }>(
              `${baseQuery} WHERE room_id = ? ORDER BY rowid DESC LIMIT 21`,
              roomId,
            )
            .toArray();
    const reports: PollReportSummary[] = rows.slice(0, 20).map((r) => ({
      cursor: r.cursor,
      id: r.id,
      title: r.title,
      started_at_ms: r.started_at_ms,
      ended_at_ms: r.ended_at_ms,
      question_count: r.question_count,
      participants: r.participants,
      total_votes: r.total_votes,
      ...(r.roster_summary ? { roster_summary: r.roster_summary } : {}),
    }));
    return {
      reports,
      next_before: rows.length > 20 ? reports[19].cursor : null,
    };
  }

  async getReport(roomId: string, batchId: string): Promise<PollReportDetail | null> {
    const row = this.sql
      .exec<{
        id: string;
        title: string;
        started_at_ms: number;
        ended_at_ms: number | null;
        question_count: number;
        participants: number;
        total_votes: number;
        roster_summary: string;
        questions: string;
      }>(
        `SELECT batch_id AS id, title, started_at_ms, ended_at_ms,
                question_count, participants, total_votes, roster_summary, questions
         FROM poll_reports WHERE room_id = ? AND batch_id = ?`,
        roomId,
        batchId,
      )
      .toArray()[0];
    if (!row) return null;
    const questions = (JSON.parse(row.questions) as Partial<ReportQuestion>[]).map((q) => ({
      id: q.id ?? "",
      title: q.title ?? "",
      options: q.options ?? [],
      counts: q.counts ?? [],
      total: q.total ?? 0,
      mode: (q.mode ?? "single") as PollMode,
      ...(q.mode_meta ? { mode_meta: q.mode_meta } : {}),
      correct_choice: q.correct_choice ?? null,
      mode_summary: q.mode_summary ?? {},
    }));
    return {
      id: row.id,
      title: row.title,
      started_at_ms: row.started_at_ms,
      ended_at_ms: row.ended_at_ms,
      question_count: row.question_count,
      participants: row.participants,
      total_votes: row.total_votes,
      ...(row.roster_summary ? { roster_summary: row.roster_summary } : {}),
      questions,
    };
  }

  // ==================== 主持台写操作 RPC（严格按 roomId 隔离） ====================

  async handleAdminAction(
    roomId: string,
    action: string,
    data: Record<string, unknown>,
  ): Promise<
    | { ok: true; pushed_to?: number; join_code?: string; stage_share_path?: string; mode_id?: string }
    | { error: string; status: number }
  > {
    try {
      this.requireRoom(roomId);
      let shouldBroadcast = false;
      let shouldSyncAlarm = false;
      const extra: { join_code?: string; stage_share_path?: string; mode_id?: string } = {};

      if (action === "create") {
        this.createQuestions(roomId, [data], data);
        shouldBroadcast = true;
        shouldSyncAlarm = true;
      } else if (action === "create_batch") {
        const questions = data.questions;
        if (!Array.isArray(questions) || questions.length < 2 || questions.length > MAX_BATCH_POLLS) {
          throw new ValidationError(`批量发题需要 2～${MAX_BATCH_POLLS} 道题`);
        }
        this.createQuestions(roomId, questions, data);
        shouldBroadcast = true;
        shouldSyncAlarm = true;
      } else if (action === "append_question") {
        this.appendQuestion(roomId, data);
        shouldBroadcast = true;
      } else if (action === "deadline") {
        this.changeDeadline(roomId, data);
        shouldBroadcast = true;
        shouldSyncAlarm = true;
      } else if (action === "close" || action === "publish") {
        this.transitionPhase(roomId, data.poll_id, action === "close" ? "closed" : "published");
        if (action === "publish") {
          this.clearRoomViewed(roomId);
        }
        shouldBroadcast = true;
        shouldSyncAlarm = true;
      } else if (action === "show_result") {
        this.showResult(roomId, data.batch_id, data.poll_id);
        this.clearRoomViewed(roomId);
        shouldBroadcast = true;
      } else if (action === "forget") {
        const device = data.device_id;
        if (typeof device !== "string" || !DEVICE_ID_RE.test(device)) {
          throw new ValidationError("设备编号无效");
        }
        if (this.onlineDeviceSet(roomId).has(device)) {
          throw new ValidationError("请先断开该设备，或直接使用踢出设备");
        }
        this.removeDeviceRegistration(roomId, device, false);
      } else if (action === "kick") {
        const device = data.device_id;
        if (typeof device !== "string" || !DEVICE_ID_RE.test(device)) {
          throw new ValidationError("设备编号无效");
        }
        this.kickDevice(roomId, device);
      } else if (action === "alias") {
        this.setAlias(roomId, data.device_id, data.alias ?? "");
      } else if (action === "device_limit") {
        this.setDeviceLimit(roomId, data.limit);
      } else if (action === "roster_config") {
        this.setRosterConfig(roomId, data);
      } else if (action === "custom_mode_save") {
        extra.mode_id = this.saveCustomMode(roomId, data);
      } else if (action === "custom_mode_delete") {
        this.deleteCustomMode(roomId, data.id);
      } else if (action === "library_save") {
        this.saveLibraryQuestion(roomId, data);
      } else if (action === "history_delete") {
        this.deleteReport(roomId, data.batch_id);
      } else if (action === "rotate_join_code") {
        extra.join_code = this.updateJoinCode(roomId, data.code);
      } else if (action === "rotate_stage_token") {
        const nextToken = randomHex(18);
        this.sql.exec("UPDATE rooms SET stage_token = ? WHERE id = ?", nextToken, roomId);
        extra.stage_share_path = `/?view=stage&stage_token=${encodeURIComponent(nextToken)}`;
      } else if (action === "open_join") {
        throw new ValidationError("云端模式暂不支持免码一键入场，请使用 4 位入场码");
      } else {
        throw new ValidationError("操作无效");
      }

      if (shouldSyncAlarm) {
        await this.syncDeadlineAlarm();
      }
      if (shouldBroadcast) {
        const { eligibleSent } = this.broadcastToRoom(roomId);
        if (action === "create" || action === "create_batch" || action === "append_question") {
          return { ok: true, pushed_to: eligibleSent };
        }
      }
      return { ok: true, ...extra };
    } catch (err) {
      if (err instanceof ValidationError) {
        return { error: err.message, status: err.status };
      }
      console.error(JSON.stringify({ message: "admin action failed", roomId, action, error: String(err) }));
      return { error: "数据写入失败，操作未确认；请稍后重试", status: 500 };
    }
  }

  private createQuestions(roomId: string, questions: unknown[], data: Record<string, unknown>): void {
    const modeLookup = (id: string) => this.getCustomMode(roomId, id);
    const entries = questions.map((question, idx) => {
      try {
        return readQuestion(question, modeLookup);
      } catch (err) {
        if (questions.length === 1 || !(err instanceof ValidationError)) throw err;
        throw new ValidationError(`第 ${idx + 1} 题：${err.message}`);
      }
    });

    const now = Date.now();
    this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      const poll = this.latestBatch(roomId);
      if (poll && poll.phase !== "published") {
        throw new ValidationError("请先公布当前投票的结果，再发起新题");
      }
      if ("previous_id" in data && data.previous_id !== (poll ? poll.id : null)) {
        throw new ValidationError("当前投票已变更，请刷新后操作");
      }
      const room = this.requireRoom(roomId);
      const registeredRows = this.sql
        .exec<{ id: string }>("SELECT id FROM devices WHERE room_id = ? ORDER BY id", roomId)
        .toArray();
      const registeredIds = registeredRows.map((r) => r.id);
      const registeredSet = new Set(registeredIds);

      const rosterMode = this.normalizeRosterMode(room.roster_mode);
      const rawRosterIds = this.parseDeviceIdList(room.roster_devices).filter((id) => registeredSet.has(id));
      let frozenRosterDevices = "[]";
      let frozenAllowLate = 1;
      let frozenEligible: string | null = null;
      const frozenExcludedSeeResults = room.excluded_see_results !== 0 ? 1 : 0;

      if (rosterMode === "selected") {
        if (rawRosterIds.length === 0) {
          throw new ValidationError("当前为「选中参与」模式，请至少选中 1 台投票器后再发起投票");
        }
        frozenRosterDevices = JSON.stringify(rawRosterIds);
        frozenAllowLate = 0;
        frozenEligible = JSON.stringify(rawRosterIds);
      } else if (rosterMode === "exclude") {
        frozenRosterDevices = JSON.stringify(rawRosterIds);
        frozenAllowLate = room.roster_allow_late ? 1 : 0;
        if (!frozenAllowLate) {
          const excludedSet = new Set(rawRosterIds);
          const remaining = registeredIds.filter((id) => !excludedSet.has(id));
          if (remaining.length === 0) {
            throw new ValidationError("当前已排除全部设备且锁定名单，请取消排除至少 1 台或开启「允许中途新机加入」");
          }
          frozenEligible = JSON.stringify(remaining);
        }
      }

      const deadline = readDeadline(data, now);
      const batchId = randomHex(8);
      entries.forEach((entry, idx) => {
        const id = idx === 0 ? batchId : randomHex(8);
        this.sql.exec(
          `INSERT INTO polls (
             id, room_id, title, options, mode, mode_meta, correct_choice, phase, created, deadline_at_ms, batch_id,
             roster_mode, roster_devices, roster_allow_late, roster_eligible, excluded_see_results
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          roomId,
          entry.title,
          entry.optionsJson,
          entry.mode,
          entry.modeMetaJson,
          entry.correctChoice,
          now / 1000,
          deadline,
          batchId,
          rosterMode,
          frozenRosterDevices,
          frozenAllowLate,
          frozenEligible,
          frozenExcludedSeeResults,
        );
      });
    });
  }

  private appendQuestion(roomId: string, data: Record<string, unknown>): void {
    const entry = readQuestion(data, (id) => this.getCustomMode(roomId, id));
    const questionId = data.question_id;
    if (typeof questionId !== "string" || !HEX16_RE.test(questionId)) {
      throw new ValidationError("追加题目的编号无效");
    }
    const now = Date.now();
    this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      const batch = this.latestBatch(roomId);
      if (!batch || batch.id !== data.batch_id) {
        throw new ValidationError("场次已变更，请核对当前投票");
      }
      const existing = this.sql
        .exec<{
          room_id: string;
          batch_id: string;
          title: string;
          options: string;
          mode: PollMode;
          mode_meta: string | null;
          correct_choice: number | null;
        }>("SELECT room_id, batch_id, title, options, mode, mode_meta, correct_choice FROM polls WHERE id = ?", questionId)
        .toArray()[0];
      if (existing) {
        if (
          existing.room_id === roomId &&
          questionId !== batch.id &&
          existing.batch_id === batch.id &&
          existing.title === entry.title &&
          existing.options === entry.optionsJson &&
          existing.mode === entry.mode &&
          (existing.mode_meta ?? null) === (entry.modeMetaJson ?? null) &&
          existing.correct_choice === entry.correctChoice
        ) {
          return;
        }
        throw new ValidationError("这个题号已用于其他内容，请重新添加");
      }
      if (batch.phase !== "open") {
        throw new ValidationError("本场已结束收票，不能追加题目");
      }
      const countRow = this.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM polls WHERE room_id = ? AND batch_id = ?",
          roomId,
          batch.id,
        )
        .toArray()[0];
      if ((countRow?.count ?? 0) >= MAX_BATCH_POLLS) {
        throw new ValidationError(`本场已达到 ${MAX_BATCH_POLLS} 题上限`);
      }
      this.sql.exec(
        `INSERT INTO polls (
           id, room_id, title, options, mode, mode_meta, correct_choice, phase, created, deadline_at_ms, batch_id,
           roster_mode, roster_devices, roster_allow_late, roster_eligible, excluded_see_results
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
        questionId,
        roomId,
        entry.title,
        entry.optionsJson,
        entry.mode,
        entry.modeMetaJson,
        entry.correctChoice,
        now / 1000,
        batch.deadline_at_ms,
        batch.id,
        batch.roster_mode,
        batch.roster_devices,
        batch.roster_allow_late,
        batch.roster_eligible,
        batch.excluded_see_results,
      );
    });
  }

  private changeDeadline(roomId: string, data: Record<string, unknown>): void {
    const now = Date.now();
    this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      const poll = this.latestBatch(roomId);
      if (!poll || poll.id !== data.poll_id) {
        throw new ValidationError("题目已变更，请刷新后操作");
      }
      if (poll.phase !== "open") {
        throw new ValidationError("投票已截止，不能修改截止时间");
      }
      if (!("duration_seconds" in data) && !("deadline_at_ms" in data)) {
        throw new ValidationError("请选择截止方式");
      }
      const deadline = readDeadline(data, now);
      this.sql.exec(
        "UPDATE polls SET deadline_at_ms = ? WHERE room_id = ? AND batch_id = ?",
        deadline,
        roomId,
        poll.id,
      );
    });
  }

  private transitionPhase(roomId: string, pollId: unknown, phase: "closed" | "published"): void {
    const now = Date.now();
    this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      const poll = this.latestBatch(roomId);
      if (!poll || poll.id !== pollId) {
        throw new ValidationError("题目已变更，请刷新后操作");
      }
      if (phase === "closed" && poll.phase !== "open") {
        throw new ValidationError("当前题目已截止");
      }
      if (phase === "published" && poll.phase === "published") {
        return;
      }
      this.finishBatch(roomId, poll, phase, now);
    });
  }

  private showResult(roomId: string, batchId: unknown, pollId: unknown): void {
    this.ensureUpToDate(roomId);
    this.ctx.storage.transactionSync(() => {
      const batch = this.latestBatch(roomId);
      if (!batch || batch.id !== batchId || batch.phase !== "published") {
        throw new ValidationError("请先公布本组结果");
      }
      if (
        typeof pollId !== "string" ||
        !this.sql
          .exec("SELECT 1 FROM polls WHERE room_id = ? AND id = ? AND batch_id = ?", roomId, pollId, batchId)
          .toArray()[0]
      ) {
        throw new ValidationError("该题不在当前投票中");
      }
      this.sql.exec("UPDATE rooms SET shown_result = ? WHERE id = ?", pollId, roomId);
    });
  }

  private removeDeviceRegistration(roomId: string, device: string, recordKick: boolean): void {
    this.ctx.storage.transactionSync(() => {
      const room = this.requireRoom(roomId);
      const existed = this.sql
        .exec("SELECT 1 FROM devices WHERE room_id = ? AND id = ?", roomId, device)
        .toArray()[0];
      if (!existed && !recordKick) {
        throw new ValidationError("该设备尚未登记");
      }
      this.sql.exec("DELETE FROM devices WHERE room_id = ? AND id = ?", roomId, device);
      const mapping = this.parseAliases(room.device_aliases);
      if (device in mapping) {
        delete mapping[device];
        this.sql.exec("UPDATE rooms SET device_aliases = ? WHERE id = ?", JSON.stringify(mapping), roomId);
      }
      const rosterIds = this.parseDeviceIdList(room.roster_devices);
      if (rosterIds.includes(device)) {
        const cleanedRoster = rosterIds.filter((id) => id !== device);
        this.sql.exec("UPDATE rooms SET roster_devices = ? WHERE id = ?", JSON.stringify(cleanedRoster), roomId);
      }
      if (recordKick) {
        this.sql.exec(
          `INSERT INTO room_kicks (room_id, device_id, kicked_code, kicked_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(room_id, device_id) DO UPDATE SET
             kicked_code = excluded.kicked_code,
             kicked_at_ms = excluded.kicked_at_ms`,
          roomId,
          device,
          room.join_code,
          Date.now(),
        );
      }
    });
  }

  private kickDevice(roomId: string, device: string): void {
    const isOnline = this.onlineDeviceSet(roomId).has(device);
    const registered = Boolean(
      this.sql.exec("SELECT 1 FROM devices WHERE room_id = ? AND id = ?", roomId, device).toArray()[0],
    );
    if (!isOnline && !registered) {
      throw new ValidationError("该设备不在当前会场中");
    }

    this.removeDeviceRegistration(roomId, device, true);

    for (const ws of this.ctx.getWebSockets()) {
      const att = this.getAttachment(ws);
      if (att.authed && att.roomId === roomId && att.deviceId === device) {
        att.authed = false;
        att.roomId = null;
        att.deviceId = null;
        att.viewedId = null;
        this.setAttachment(ws, att);
        this.sendWsErrorAndClose(ws, "已被移出会场，长按确定可换码");
      }
    }
  }

  private updateJoinCode(roomId: string, rawCode: unknown): string {
    return this.ctx.storage.transactionSync(() => {
      const room = this.requireRoom(roomId);
      let nextCode: string;
      if (rawCode === undefined || rawCode === null || rawCode === "") {
        nextCode = this.allocateUniqueJoinCode();
      } else {
        if (typeof rawCode !== "string") {
          throw new ValidationError("请输入 4 位纯数字入场码");
        }
        const cleaned = rawCode.trim();
        if (!JOIN_CODE_RE.test(cleaned)) {
          throw new ValidationError("请输入 4 位纯数字入场码");
        }
        if (cleaned === room.join_code) {
          return cleaned;
        }
        const conflict = this.sql
          .exec("SELECT 1 FROM rooms WHERE join_code = ? AND id != ?", cleaned, roomId)
          .toArray()[0];
        if (conflict) {
          throw new ValidationError("该入场码已被其他会场使用，请换一个 4 位数字", 409);
        }
        nextCode = cleaned;
      }
      this.sql.exec("UPDATE rooms SET join_code = ? WHERE id = ?", nextCode, roomId);
      // 更换新入场码后，之前按旧码记录的移出拦截自动清空
      this.sql.exec("DELETE FROM room_kicks WHERE room_id = ?", roomId);
      return nextCode;
    });
  }

  private setAlias(roomId: string, device: unknown, alias: unknown): void {
    if (typeof device !== "string" || !DEVICE_ID_RE.test(device)) {
      throw new ValidationError("设备编号无效");
    }
    if (typeof alias !== "string") {
      throw new ValidationError("设备备注必须是文字");
    }
    const cleaned = alias.trim();
    if (Array.from(cleaned).length > MAX_ALIAS_LENGTH) {
      throw new ValidationError(`设备备注最多 ${MAX_ALIAS_LENGTH} 个字符`);
    }
    for (const ch of cleaned) {
      const code = ch.charCodeAt(0);
      if (code < 32 || code === 127) {
        throw new ValidationError("设备备注不能包含换行或控制字符");
      }
    }
    this.ctx.storage.transactionSync(() => {
      const room = this.requireRoom(roomId);
      if (!this.sql.exec("SELECT 1 FROM devices WHERE room_id = ? AND id = ?", roomId, device).toArray()[0]) {
        throw new ValidationError("该设备尚未登记");
      }
      const mapping = this.parseAliases(room.device_aliases);
      if (cleaned) {
        mapping[device] = cleaned;
      } else {
        delete mapping[device];
      }
      this.sql.exec("UPDATE rooms SET device_aliases = ? WHERE id = ?", JSON.stringify(mapping), roomId);
    });
  }

  private setDeviceLimit(roomId: string, limit: unknown): void {
    if (!isStrictInt(limit) || limit < 1 || limit > MAX_DEVICE_LIMIT) {
      throw new ValidationError(`请输入 1～${MAX_DEVICE_LIMIT} 的整数作为设备上限`);
    }
    this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM devices WHERE room_id = ?", roomId)
        .toArray()[0];
      const registered = row ? row.count : 0;
      if (limit < registered) {
        throw new ValidationError(`已有 ${registered} 台设备登记，设备上限不能更低。可先移除离线设备`);
      }
      this.sql.exec("UPDATE rooms SET device_limit = ? WHERE id = ?", limit, roomId);
    });
  }

  private setRosterConfig(roomId: string, data: Record<string, unknown>): void {
    const now = Date.now();
    this.ensureUpToDate(roomId, now);
    this.ctx.storage.transactionSync(() => {
      const batch = this.latestBatch(roomId);
      if (batch && batch.phase !== "published") {
        throw new ValidationError("本轮投票进行中，参与名单已锁定；请等待公布结果后再调整下一轮参与设备", 409);
      }

      const room = this.requireRoom(roomId);
      let mode: RosterMode = this.normalizeRosterMode(room.roster_mode);
      if ("mode" in data) {
        if (typeof data.mode !== "string" || !ROSTER_MODES.has(data.mode as RosterMode)) {
          throw new ValidationError("参与设备模式无效");
        }
        mode = data.mode as RosterMode;
      }

      const registeredRows = this.sql
        .exec<{ id: string }>("SELECT id FROM devices WHERE room_id = ?", roomId)
        .toArray();
      const registeredSet = new Set(registeredRows.map((r) => r.id));

      let deviceIds = this.parseDeviceIdList(room.roster_devices).filter((id) => registeredSet.has(id));
      if ("device_ids" in data) {
        if (!Array.isArray(data.device_ids)) {
          throw new ValidationError("设备列表格式无效");
        }
        const seen = new Set<string>();
        const nextIds: string[] = [];
        for (const item of data.device_ids) {
          if (typeof item !== "string" || !DEVICE_ID_RE.test(item)) {
            throw new ValidationError("包含无效的设备编号");
          }
          if (!registeredSet.has(item)) {
            throw new ValidationError("列表中包含尚未登记或已移除的设备，请刷新后重试");
          }
          if (!seen.has(item)) {
            seen.add(item);
            nextIds.push(item);
          }
        }
        deviceIds = nextIds;
      } else if (mode === "all") {
        deviceIds = [];
      }

      if (mode === "all") {
        deviceIds = [];
      }

      let allowLate = Boolean(room.roster_allow_late);
      if ("allow_late_join" in data) {
        if (typeof data.allow_late_join !== "boolean") {
          throw new ValidationError("中途加入选项格式无效");
        }
        allowLate = data.allow_late_join;
      }
      if (mode === "all") allowLate = true;
      if (mode === "selected") allowLate = false;

      let excludedSeeResults = room.excluded_see_results !== 0;
      if ("excluded_see_results" in data) {
        if (typeof data.excluded_see_results !== "boolean") {
          throw new ValidationError("旁观结果选项格式无效");
        }
        excludedSeeResults = data.excluded_see_results;
      }

      this.sql.exec(
        `UPDATE rooms
         SET roster_mode = ?, roster_devices = ?, roster_allow_late = ?, excluded_see_results = ?
         WHERE id = ?`,
        mode,
        JSON.stringify(deviceIds),
        allowLate ? 1 : 0,
        excludedSeeResults ? 1 : 0,
        roomId,
      );
    });
  }

  private saveCustomMode(roomId: string, data: Record<string, unknown>): string {
    const parsed = parseCustomModeInput(data);
    const rawId = data.id;
    let modeId: string | null = null;
    if (rawId !== undefined && rawId !== null && rawId !== "") {
      if (typeof rawId !== "string" || !HEX16_RE.test(rawId)) {
        throw new ValidationError("自定义模式编号无效");
      }
      modeId = rawId;
    }

    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const existingModes = this.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM custom_modes WHERE room_id = ?", roomId)
        .toArray();

      const dup = existingModes.find(
        (m) => m.name.toLowerCase() === parsed.name.toLowerCase() && m.id !== modeId,
      );
      if (dup) {
        throw new ValidationError(`已存在名为「${parsed.name}」的自定义模式，请换一个名称`, 409);
      }

      const fixedJson = parsed.fixed_options ? JSON.stringify(parsed.fixed_options) : null;
      const ruleJson = JSON.stringify(parsed.rule_config);

      if (modeId) {
        const exists = existingModes.some((m) => m.id === modeId);
        if (!exists) {
          throw new ValidationError("找不到要编辑的自定义模式，可能已被删除", 404);
        }
        this.sql.exec(
          `UPDATE custom_modes
           SET name = ?, guide = ?, base_kind = ?, fixed_options = ?, rule_config = ?, updated_at_ms = ?
           WHERE room_id = ? AND id = ?`,
          parsed.name,
          parsed.guide,
          parsed.base_kind,
          fixedJson,
          ruleJson,
          now,
          roomId,
          modeId,
        );
        return modeId;
      }

      if (existingModes.length >= MAX_CUSTOM_MODES) {
        throw new ValidationError(`单个会场最多保存 ${MAX_CUSTOM_MODES} 个自定义投票模式，请先删除不需要的模式`);
      }
      const nextId = randomHex(8);
      this.sql.exec(
        `INSERT INTO custom_modes (room_id, id, name, guide, base_kind, fixed_options, rule_config, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        roomId,
        nextId,
        parsed.name,
        parsed.guide,
        parsed.base_kind,
        fixedJson,
        ruleJson,
        now,
      );
      return nextId;
    });
  }

  private deleteCustomMode(roomId: string, rawId: unknown): void {
    if (typeof rawId !== "string" || !HEX16_RE.test(rawId)) {
      throw new ValidationError("自定义模式编号无效");
    }
    this.ctx.storage.transactionSync(() => {
      const existed = this.sql
        .exec("SELECT 1 FROM custom_modes WHERE room_id = ? AND id = ?", roomId, rawId)
        .toArray()[0];
      if (!existed) {
        throw new ValidationError("找不到要删除的自定义模式", 404);
      }
      this.sql.exec("DELETE FROM custom_modes WHERE room_id = ? AND id = ?", roomId, rawId);
    });
  }

  private saveLibraryQuestion(roomId: string, data: Record<string, unknown>): void {
    const questionId = data.id;
    const revision = data.revision ?? null;
    if (typeof questionId !== "string" || !HEX16_RE.test(questionId)) {
      throw new ValidationError("题库编号无效");
    }
    if (revision !== null && (!isStrictInt(revision) || revision < 1)) {
      throw new ValidationError("题库版本无效");
    }
    const entry = readQuestion(data, (id) => this.getCustomMode(roomId, id));
    this.ctx.storage.transactionSync(() => {
      const current = this.sql
        .exec<{
          title: string;
          options: string;
          mode: PollMode;
          mode_meta: string | null;
          correct_choice: number | null;
          revision: number;
        }>(
          "SELECT title, options, mode, mode_meta, correct_choice, revision FROM question_library WHERE room_id = ? AND id = ?",
          roomId,
          questionId,
        )
        .toArray()[0];
      if (!current) {
        if (revision !== null) {
          throw new ValidationError("找不到这道题，请返回题库再试");
        }
        this.sql.exec(
          `INSERT INTO question_library (room_id, id, title, options, mode, mode_meta, correct_choice, revision, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          roomId,
          questionId,
          entry.title,
          entry.optionsJson,
          entry.mode,
          entry.modeMetaJson,
          entry.correctChoice,
          Date.now(),
        );
        return;
      }
      if (
        current.title === entry.title &&
        current.options === entry.optionsJson &&
        current.mode === entry.mode &&
        (current.mode_meta ?? null) === (entry.modeMetaJson ?? null) &&
        current.correct_choice === entry.correctChoice
      ) {
        return;
      }
      if (revision !== current.revision) {
        throw new ValidationError("题库里的这道题已有新版本，请返回题库重新打开");
      }
      this.sql.exec(
        `UPDATE question_library
         SET title = ?, options = ?, mode = ?, mode_meta = ?, correct_choice = ?, revision = revision + 1, updated_at_ms = ?
         WHERE room_id = ? AND id = ?`,
        entry.title,
        entry.optionsJson,
        entry.mode,
        entry.modeMetaJson,
        entry.correctChoice,
        Date.now(),
        roomId,
        questionId,
      );
    });
  }

  private deleteReport(roomId: string, batchId: unknown): void {
    if (typeof batchId !== "string" || !HEX16_RE.test(batchId)) {
      throw new ValidationError("投票记录编号无效");
    }
    this.ctx.storage.transactionSync(() => {
      const existed = this.sql
        .exec("SELECT 1 FROM poll_reports WHERE room_id = ? AND batch_id = ?", roomId, batchId)
        .toArray()[0];
      if (existed) {
        this.sql.exec("DELETE FROM poll_reports WHERE room_id = ? AND batch_id = ?", roomId, batchId);
        this.sql.exec("UPDATE polls SET history_deleted = 1 WHERE room_id = ? AND id = ?", roomId, batchId);
        return;
      }
      const alreadyDeleted = this.sql
        .exec("SELECT 1 FROM polls WHERE room_id = ? AND id = ? AND history_deleted = 1", roomId, batchId)
        .toArray()[0];
      if (!alreadyDeleted) {
        throw new ValidationError("找不到可删除的历史记录");
      }
    });
  }
}
