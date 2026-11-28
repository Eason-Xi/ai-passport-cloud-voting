import fontCoverage from "../public/font-coverage.json";
import type {
  CustomMode,
  CustomModeSpec,
  ModeSummary,
  ParsedQuestion,
  PassOperator,
  PollMode,
  PollReportDetail,
} from "./types.js";

export const DEFAULT_DEVICE_LIMIT = 10;
export const MAX_DEVICE_LIMIT = 200;
export const MAX_ALIAS_LENGTH = 20;
export const MAX_CUSTOM_MODES = 30;
export const MAX_CUSTOM_MODE_NAME = 20;
export const MAX_CUSTOM_MODE_GUIDE = 80;
export const MAX_CUSTOM_MODE_UNIT = 6;
export const MAX_MESSAGE_BYTES = 4096;
export const MAX_ADMIN_BODY_BYTES = 128 * 1024;
export const MAX_POLL_OPTIONS = 10;
export const MAX_BATCH_POLLS = 50;
export const MAX_DEADLINE_MS = 253402300799999; // 公历 9999 年末的 Unix 毫秒数
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
export const OTP_TTL_MS = 5 * 60 * 1000; // 验证码有效期 5 分钟
export const OTP_COOLDOWN_MS = 60 * 1000; // 同邮箱发送冷却 60 秒
export const OTP_MAX_ATTEMPTS = 5; // 单次验证码最多错误尝试 5 次
export const OTP_HOURLY_EMAIL_LIMIT = 5; // 同邮箱每小时最多发送 5 次
export const OTP_HOURLY_IP_LIMIT = 15; // 同 IP 每小时最多发送 15 次

export const MODE_LABELS: Record<PollMode, string> = {
  single: "普通单选",
  approval: "赞成 / 反对 / 弃权",
  rating: "五分评分",
  quiz: "答题测验",
};

export const FIXED_OPTIONS: Partial<Record<PollMode, readonly string[]>> = {
  approval: ["赞成", "反对", "弃权"],
  rating: ["1 分", "2 分", "3 分", "4 分", "5 分"],
};

const FONT_RANGES: ReadonlyArray<readonly [number, number]> = fontCoverage.ranges.map(
  (pair) => [pair[0], pair[1]] as const,
);

export class ValidationError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ValidationError";
    this.status = status;
  }
}

export function isCodePointSupported(cp: number): boolean {
  let low = 0;
  let high = FONT_RANGES.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [start, end] = FONT_RANGES[mid];
    if (cp < start) {
      high = mid - 1;
    } else if (cp > end) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export function supportedText(raw: unknown, maximum: number, name: string): string {
  if (typeof raw !== "string") {
    throw new ValidationError(`${name}必须是文字`);
  }
  const text = raw.trim();
  const chars = Array.from(text);
  if (chars.length < 1 || chars.length > maximum) {
    throw new ValidationError(`${name}须为 1～${maximum} 个字符`);
  }
  const missingSet = new Set<string>();
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || !isCodePointSupported(cp)) {
      missingSet.add(ch);
    }
  }
  if (missingSet.size > 0) {
    const missing = Array.from(missingSet).sort();
    throw new ValidationError(`投票器字库暂不支持：${missing.slice(0, 12).join("")}，请换成常用汉字或英文`);
  }
  return text;
}

export function isStrictInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function readDeadline(data: Record<string, unknown>, now: number): number | null {
  let deadline: unknown;
  if ("duration_seconds" in data) {
    const duration = data.duration_seconds;
    if ("deadline_at_ms" in data || !isStrictInt(duration) || duration <= 0) {
      throw new ValidationError("请指定一种截止方式，时长须为正整数秒");
    }
    deadline = now + duration * 1000;
  } else {
    deadline = data.deadline_at_ms ?? null;
  }
  if (deadline !== null) {
    if (!isStrictInt(deadline) || !(now < deadline && deadline <= MAX_DEADLINE_MS)) {
      throw new ValidationError("截止时间须晚于主持服务当前时间，且在有效日期范围内");
    }
    return deadline;
  }
  return null;
}

const BUILTIN_MODE_NAMES = new Set(Object.values(MODE_LABELS).map((v) => v.toLowerCase()));

function cleanPlainText(raw: unknown, minChars: number, maxChars: number, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new ValidationError(`${fieldName}必须是文字`);
  }
  const text = raw.trim();
  const len = Array.from(text).length;
  if (len < minChars || len > maxChars) {
    throw new ValidationError(
      minChars === 0 ? `${fieldName}最多 ${maxChars} 个字符` : `${fieldName}须为 ${minChars}～${maxChars} 个字符`,
    );
  }
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) {
      throw new ValidationError(`${fieldName}不能包含换行或控制字符`);
    }
  }
  return text;
}

function readPassPct(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 100) {
    throw new ValidationError("通过线须为大于 0 且不超过 100 的百分比数值");
  }
  return Math.round(raw * 10) / 10;
}

function readPassOp(raw: unknown): PassOperator {
  if (raw === "gt" || raw === "gte") return raw;
  throw new ValidationError("通过线判定方式无效");
}

function readWeights(raw: unknown, optionCount: number): number[] {
  if (!Array.isArray(raw) || raw.length !== optionCount) {
    throw new ValidationError(`需要为全部 ${optionCount} 个选项设置分值`);
  }
  return raw.map((item, idx) => {
    if (typeof item !== "number" || !Number.isFinite(item) || item < -1000 || item > 1000) {
      throw new ValidationError(`第 ${idx + 1} 个选项的分值须为 -1000～1000 之间的数字`);
    }
    return Math.round(item * 100) / 100;
  });
}

export interface ParsedCustomModeInput {
  name: string;
  guide: string;
  base_kind: PollMode;
  fixed_options: string[] | null;
  rule_config: {
    yes_index?: number;
    abstain_index?: number | null;
    pass_pct?: number;
    pass_op?: PassOperator;
    weights?: number[];
    unit?: string;
  };
}

export function parseCustomModeInput(data: Record<string, unknown>): ParsedCustomModeInput {
  const name = cleanPlainText(data.name, 1, MAX_CUSTOM_MODE_NAME, "模式名称");
  if (BUILTIN_MODE_NAMES.has(name.toLowerCase())) {
    throw new ValidationError("模式名称不能与内置投票模式重名");
  }
  const guide =
    data.guide === undefined || data.guide === null || data.guide === ""
      ? ""
      : cleanPlainText(data.guide, 0, MAX_CUSTOM_MODE_GUIDE, "模式说明");

  const rawBase = data.base_kind;
  if (typeof rawBase !== "string" || !(rawBase in MODE_LABELS)) {
    throw new ValidationError("基础统计类型无效");
  }
  const baseKind = rawBase as PollMode;

  let fixedOptions: string[] | null = null;
  const rawFixed = data.fixed_options;
  const requiresFixed = baseKind === "approval" || baseKind === "rating";
  if (requiresFixed || (rawFixed !== undefined && rawFixed !== null)) {
    if (!Array.isArray(rawFixed) || rawFixed.length < 2 || rawFixed.length > MAX_POLL_OPTIONS) {
      throw new ValidationError(
        requiresFixed
          ? `该统计类型须预设 2～${MAX_POLL_OPTIONS} 个固定选项`
          : `预设选项须为 2～${MAX_POLL_OPTIONS} 项`,
      );
    }
    fixedOptions = rawFixed.map((item) => supportedText(item, 24, "预设选项"));
    if (new Set(fixedOptions).size !== fixedOptions.length) {
      throw new ValidationError("预设选项不能重复");
    }
  }

  const ruleConfig: ParsedCustomModeInput["rule_config"] = {};
  if (baseKind === "approval") {
    const count = fixedOptions!.length;
    const yesIndex = data.yes_index === undefined ? 0 : data.yes_index;
    if (!isStrictInt(yesIndex) || yesIndex < 0 || yesIndex >= count) {
      throw new ValidationError("请选择有效的「赞成/通过」选项");
    }
    const rawAbstain = data.abstain_index === undefined ? null : data.abstain_index;
    let abstainIndex: number | null = null;
    if (rawAbstain !== null) {
      if (!isStrictInt(rawAbstain) || rawAbstain < 0 || rawAbstain >= count) {
        throw new ValidationError("弃权选项下标无效");
      }
      if (rawAbstain === yesIndex) {
        throw new ValidationError("弃权项不能与赞成项相同");
      }
      if (count < 3) {
        throw new ValidationError("仅有 2 个选项时不能设置弃权项");
      }
      abstainIndex = rawAbstain;
    }
    const passPct = readPassPct(data.pass_pct === undefined ? 50 : data.pass_pct);
    const passOp = readPassOp(data.pass_op === undefined ? "gt" : data.pass_op);
    if (passPct === 100 && passOp === "gt") {
      throw new ValidationError("100% 通过线请选用「达到（≥）」判定");
    }
    ruleConfig.yes_index = yesIndex;
    ruleConfig.abstain_index = abstainIndex;
    ruleConfig.pass_pct = passPct;
    ruleConfig.pass_op = passOp;
  } else if (baseKind === "rating") {
    ruleConfig.weights = readWeights(data.weights, fixedOptions!.length);
    ruleConfig.unit =
      data.unit === undefined || data.unit === null
        ? "分"
        : cleanPlainText(data.unit, 0, MAX_CUSTOM_MODE_UNIT, "分值单位");
  }

  return {
    name,
    guide,
    base_kind: baseKind,
    fixed_options: fixedOptions,
    rule_config: ruleConfig,
  };
}

export function customModeToSpec(custom: CustomMode): CustomModeSpec {
  const spec: CustomModeSpec = {
    id: custom.id,
    name: custom.name,
    base_kind: custom.base_kind,
  };
  if (custom.base_kind === "approval") {
    spec.yes_index = custom.yes_index ?? 0;
    spec.abstain_index = custom.abstain_index ?? null;
    spec.pass_pct = custom.pass_pct ?? 50;
    spec.pass_op = custom.pass_op ?? "gt";
  } else if (custom.base_kind === "rating") {
    spec.weights = custom.weights ? [...custom.weights] : [];
    spec.unit = custom.unit ?? "分";
  }
  return spec;
}

export function validateModeMeta(raw: unknown, expectedMode: PollMode, optionCount: number): CustomModeSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("自定义模式快照格式无效");
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && /^[0-9a-f]{16}$/.test(obj.id) ? obj.id : "0000000000000000";
  const name = cleanPlainText(obj.name, 1, MAX_CUSTOM_MODE_NAME, "模式名称");
  const spec: CustomModeSpec = { id, name, base_kind: expectedMode };

  if (expectedMode === "approval") {
    const yesIndex = obj.yes_index === undefined ? 0 : obj.yes_index;
    if (!isStrictInt(yesIndex) || yesIndex < 0 || yesIndex >= optionCount) {
      throw new ValidationError("自定义表决模式的赞成项配置无效");
    }
    const rawAbstain = obj.abstain_index === undefined ? null : obj.abstain_index;
    let abstainIndex: number | null = null;
    if (rawAbstain !== null) {
      if (!isStrictInt(rawAbstain) || rawAbstain < 0 || rawAbstain >= optionCount || rawAbstain === yesIndex || optionCount < 3) {
        throw new ValidationError("自定义表决模式的弃权项配置无效");
      }
      abstainIndex = rawAbstain;
    }
    const passPct = readPassPct(obj.pass_pct === undefined ? 50 : obj.pass_pct);
    const passOp = readPassOp(obj.pass_op === undefined ? "gt" : obj.pass_op);
    if (passPct === 100 && passOp === "gt") {
      throw new ValidationError("100% 通过线请选用「达到（≥）」判定");
    }
    spec.yes_index = yesIndex;
    spec.abstain_index = abstainIndex;
    spec.pass_pct = passPct;
    spec.pass_op = passOp;
  } else if (expectedMode === "rating") {
    spec.weights = readWeights(obj.weights, optionCount);
    spec.unit =
      obj.unit === undefined || obj.unit === null
        ? "分"
        : cleanPlainText(obj.unit, 0, MAX_CUSTOM_MODE_UNIT, "分值单位");
  }
  return spec;
}

export function readQuestion(
  data: unknown,
  customModeLookup?: (id: string) => CustomMode | null,
): ParsedQuestion {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ValidationError("题目格式无效");
  }
  const obj = data as Record<string, unknown>;
  const title = supportedText(obj.title, 60, "题目");

  let mode: PollMode;
  let options: string[];
  let modeMeta: CustomModeSpec | null = null;

  const rawCustomId = obj.custom_mode_id;
  if (typeof rawCustomId === "string" && rawCustomId.trim() !== "") {
    if (!/^[0-9a-f]{16}$/.test(rawCustomId)) {
      throw new ValidationError("自定义模式编号无效");
    }
    const found = customModeLookup ? customModeLookup(rawCustomId) : null;
    if (found) {
      mode = found.base_kind;
      if (found.fixed_options) {
        options = [...found.fixed_options];
      } else {
        const rawOptions = obj.options;
        if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_POLL_OPTIONS) {
          throw new ValidationError(`需要 2～${MAX_POLL_OPTIONS} 个选项`);
        }
        options = rawOptions.map((item) => supportedText(item, 24, "选项"));
        if (new Set(options).size !== options.length) {
          throw new ValidationError("选项不能重复");
        }
      }
      modeMeta = customModeToSpec(found);
    } else if (obj.mode_meta) {
      // 原自定义模式已删除但从题库复用快照时，继续完整支持
      const rawMode = obj.mode === undefined ? "single" : obj.mode;
      if (typeof rawMode !== "string" || !(rawMode in MODE_LABELS)) {
        throw new ValidationError("投票模式无效");
      }
      mode = rawMode as PollMode;
      const rawOptions = obj.options;
      if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_POLL_OPTIONS) {
        throw new ValidationError(`需要 2～${MAX_POLL_OPTIONS} 个选项`);
      }
      options = rawOptions.map((item) => supportedText(item, 24, "选项"));
      if (new Set(options).size !== options.length) {
        throw new ValidationError("选项不能重复");
      }
      modeMeta = validateModeMeta(obj.mode_meta, mode, options.length);
    } else {
      throw new ValidationError("所选自定义投票模式不存在或已被删除，请重新选择模式");
    }
  } else if (obj.mode_meta !== undefined && obj.mode_meta !== null) {
    const rawMode = obj.mode === undefined ? "single" : obj.mode;
    if (typeof rawMode !== "string" || !(rawMode in MODE_LABELS)) {
      throw new ValidationError("投票模式无效");
    }
    mode = rawMode as PollMode;
    const rawOptions = obj.options;
    if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_POLL_OPTIONS) {
      throw new ValidationError(`需要 2～${MAX_POLL_OPTIONS} 个选项`);
    }
    options = rawOptions.map((item) => supportedText(item, 24, "选项"));
    if (new Set(options).size !== options.length) {
      throw new ValidationError("选项不能重复");
    }
    modeMeta = validateModeMeta(obj.mode_meta, mode, options.length);
  } else {
    const rawMode = obj.mode === undefined ? "single" : obj.mode;
    if (typeof rawMode !== "string" || !(rawMode in MODE_LABELS)) {
      throw new ValidationError("投票模式无效");
    }
    mode = rawMode as PollMode;
    const fixed = FIXED_OPTIONS[mode];
    if (fixed) {
      options = [...fixed];
    } else {
      const rawOptions = obj.options;
      if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > MAX_POLL_OPTIONS) {
        throw new ValidationError(`需要 2～${MAX_POLL_OPTIONS} 个选项`);
      }
      options = rawOptions.map((item) => supportedText(item, 24, "选项"));
      if (new Set(options).size !== options.length) {
        throw new ValidationError("选项不能重复");
      }
    }
  }

  let correctChoice: number | null = null;
  if (mode === "quiz") {
    const rawCorrect = obj.correct_choice;
    if (!isStrictInt(rawCorrect) || rawCorrect < 0 || rawCorrect >= options.length) {
      throw new ValidationError("请为测验题选择有效的正确选项");
    }
    correctChoice = rawCorrect;
  }
  return {
    title,
    optionsJson: JSON.stringify(options),
    mode,
    modeMeta,
    modeMetaJson: modeMeta ? JSON.stringify(modeMeta) : null,
    correctChoice,
  };
}

export function modeSummary(
  mode: PollMode,
  correctChoice: number | null,
  counts: number[],
  modeMeta: CustomModeSpec | null = null,
): ModeSummary {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (mode === "approval") {
    const yesIndex = modeMeta?.yes_index ?? 0;
    const abstainIndex = modeMeta && "abstain_index" in modeMeta ? (modeMeta.abstain_index ?? null) : 2;
    const passPct = modeMeta?.pass_pct ?? 50;
    const passOp = modeMeta?.pass_op ?? "gt";
    const yes = counts[yesIndex] ?? 0;
    const abstain = abstainIndex !== null ? (counts[abstainIndex] ?? 0) : 0;
    const valid = Math.max(0, total - abstain);
    const no = Math.max(0, valid - yes);
    const approvalPct = valid > 0 ? (100 * yes) / valid : null;
    const passed =
      approvalPct !== null
        ? passOp === "gte"
          ? approvalPct + 1e-9 >= passPct
          : approvalPct > passPct + 1e-9
        : null;
    return {
      yes,
      no,
      abstain,
      approval_pct: approvalPct,
      passed,
      ...(modeMeta ? { pass_pct: passPct, pass_op: passOp, has_abstain: abstainIndex !== null } : {}),
    };
  }
  if (mode === "rating") {
    const weights = modeMeta?.weights;
    const weighted = counts.reduce(
      (sum, count, idx) => sum + (weights ? (weights[idx] ?? idx + 1) : idx + 1) * count,
      0,
    );
    const average = total > 0 ? weighted / total : null;
    return {
      average,
      ...(modeMeta
        ? {
            total_score: total > 0 ? Math.round(weighted * 100) / 100 : null,
            unit: modeMeta.unit ?? "分",
          }
        : {}),
    };
  }
  if (mode === "quiz") {
    const correct = correctChoice !== null ? (counts[correctChoice] ?? 0) : 0;
    return {
      correct_count: correct,
      correct_pct: total > 0 ? (100 * correct) / total : null,
    };
  }
  return {};
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomDigits(length: number): string {
  // 拒绝采样，保证 0..10^length-1 严格均匀分布
  const modulo = 10 ** length;
  const limit = Math.floor(0x100000000 / modulo) * modulo;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % modulo).padStart(length, "0");
    }
  }
}

export function randomJoinCode(): string {
  return randomDigits(4);
}

export function randomOtpCode(): string {
  return randomDigits(6);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ValidationError("请输入有效的邮箱地址");
  }
  const email = raw.trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new ValidationError("邮箱格式无效，请检查后重试");
  }
  const [local] = email.split("@");
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw new ValidationError("邮箱格式无效，请检查后重试");
  }
  return email;
}

export function isEmailAllowed(email: string, allowListRaw?: string): boolean {
  if (!allowListRaw || !allowListRaw.trim()) return true;
  const rules = allowListRaw
    .split(/[,\n;\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (rules.length === 0) return true;
  return rules.some((rule) => (rule.startsWith("@") ? email.endsWith(rule) : email === rule));
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function csvEscape(cell: string | number): string {
  const text = String(cell);
  const safe = /^[=+\-@]/.test(text.trimStart()) ? `'${text}` : text;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatBeijingTimestamp(ms: number | null): string {
  if (ms === null) return "";
  const shifted = new Date(ms + 8 * 3600 * 1000);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  const ss = String(shifted.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function formatReportCsv(report: PollReportDetail): string {
  const rows: string[] = [];
  const pushRow = (values: Array<string | number>) => {
    rows.push(values.map(csvEscape).join(","));
  };
  pushRow([
    "发起时间（北京时间）",
    "结束时间（北京时间）",
    "参与人数",
    "整场票数",
    "题号",
    "题目",
    "本题票数",
    "选项编号",
    "选项",
    "选项票数",
    "得票比例",
    "投票模式",
    "正确选项",
    "模式统计",
    "参与范围",
  ]);
  const shared = [
    formatBeijingTimestamp(report.started_at_ms),
    formatBeijingTimestamp(report.ended_at_ms),
    report.participants,
    report.total_votes,
  ];
  const rosterLabel = report.roster_summary || "全员参与";
  report.questions.forEach((question, qIndex) => {
    const total = question.total;
    const mode = question.mode;
    const correctChoice = question.correct_choice;
    const answer = correctChoice !== null ? String.fromCharCode(65 + correctChoice) : "";
    let stats = "";
    if (mode === "approval") {
      const s = question.mode_summary as {
        approval_pct: number | null;
        passed: boolean | null;
        pass_pct?: number;
        pass_op?: PassOperator;
        has_abstain?: boolean;
      };
      if (s.approval_pct === null) {
        stats = "无有效表决票";
      } else {
        const outcome = s.passed ? "通过" : "未通过";
        const abstainNote = s.has_abstain === false ? "" : "（不计弃权）";
        const thresholdNote =
          s.pass_pct !== undefined ? ` · 阈值 ${s.pass_op === "gte" ? "≥" : ">"}${s.pass_pct}%` : "";
        stats = `${outcome} · 赞成率 ${s.approval_pct.toFixed(1)}%${abstainNote}${thresholdNote}`;
      }
    } else if (mode === "rating") {
      const s = question.mode_summary as {
        average: number | null;
        total_score?: number | null;
        unit?: string;
      };
      const unit = s.unit ?? "分";
      const suffix = unit ? ` ${unit}` : "";
      if (s.average === null) {
        stats = "暂无评分";
      } else {
        const totalPart =
          s.total_score !== undefined && s.total_score !== null ? ` · 总计 ${s.total_score}${suffix}` : "";
        stats = `平均 ${s.average.toFixed(2)}${suffix}${totalPart}`;
      }
    } else if (mode === "quiz") {
      const s = question.mode_summary as { correct_count: number; correct_pct: number | null };
      stats =
        s.correct_pct !== null
          ? `答对 ${s.correct_count} 人 · 正确率 ${s.correct_pct.toFixed(1)}%`
          : "暂无作答";
    }
    const modeLabel = question.mode_meta?.name || MODE_LABELS[mode];
    const extra = [modeLabel, answer, stats, rosterLabel];
    question.options.forEach((option, i) => {
      const count = question.counts[i] ?? 0;
      const percent = total > 0 ? (100 * count) / total : 0;
      pushRow([
        ...shared,
        qIndex + 1,
        question.title,
        total,
        String.fromCharCode(65 + i),
        option,
        count,
        `${percent.toFixed(1)}%`,
        ...extra,
      ]);
    });
  });
  return "\ufeff" + rows.join("\r\n") + "\r\n";
}
