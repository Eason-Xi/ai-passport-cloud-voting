export type PollMode = "single" | "approval" | "rating" | "quiz";
export type PollPhase = "open" | "closed" | "published";
export type RosterMode = "all" | "selected" | "exclude";
export type PassOperator = "gt" | "gte";

export interface CustomModeSpec {
  id: string;
  name: string;
  base_kind: PollMode;
  yes_index?: number;
  abstain_index?: number | null;
  pass_pct?: number;
  pass_op?: PassOperator;
  weights?: number[];
  unit?: string;
}

export interface CustomMode {
  id: string;
  name: string;
  guide: string;
  base_kind: PollMode;
  fixed_options: string[] | null;
  yes_index?: number;
  abstain_index?: number | null;
  pass_pct?: number;
  pass_op?: PassOperator;
  weights?: number[];
  unit?: string;
  updated_at_ms: number;
}

export interface RosterConfig {
  mode: RosterMode;
  device_ids: string[];
  allow_late_join: boolean;
  excluded_see_results: boolean;
}

export interface ActiveRosterState {
  mode: RosterMode;
  locked: boolean;
  device_ids: string[];
  allow_late_join: boolean;
  excluded_see_results: boolean;
  eligible_total: number;
  eligible_online: number;
  excluded_count: number;
  summary: string;
}

export interface ModeSummaryApproval {
  yes: number;
  no: number;
  abstain: number;
  approval_pct: number | null;
  passed: boolean | null;
  pass_pct?: number;
  pass_op?: PassOperator;
  has_abstain?: boolean;
}

export interface ModeSummaryRating {
  average: number | null;
  total_score?: number | null;
  unit?: string;
}

export interface ModeSummaryQuiz {
  correct_count: number;
  correct_pct: number | null;
}

export type ModeSummary =
  | Record<string, never>
  | ModeSummaryApproval
  | ModeSummaryRating
  | ModeSummaryQuiz;

export interface PollItemHost {
  id: string;
  title: string;
  options: string[];
  phase: PollPhase;
  my_choice: number;
  deadline_at_ms?: number;
  remaining_ms?: number;
  counts: number[];
  total: number;
  mode: PollMode;
  mode_meta?: CustomModeSpec | null;
  correct_choice: number | null;
  mode_summary: ModeSummary;
}

export interface PollItemDevice {
  id: string;
  title: string;
  options: string[];
  phase: PollPhase;
  my_choice: number;
  deadline_at_ms?: number;
  remaining_ms?: number;
  counts?: number[];
  total?: number;
  batch?: {
    index: number;
    count: number;
    answered: number;
    next?: string;
    prev?: string;
  };
}

export interface DeviceSnapshot {
  v: 1;
  type: "state";
  poll: PollItemDevice | null;
  join_code?: string;
  standby_reason?: "excluded" | "observer";
}

export interface DeviceStatus {
  id: string;
  online: boolean;
  answered: number;
  voted: boolean;
  alias: string;
  eligible: boolean;
  active_eligible: boolean | null;
}

export interface HostStateResponse {
  v: 1;
  type: "state";
  server_now_ms: number;
  poll: PollItemHost | null;
  batch?: {
    id: string;
    polls: PollItemHost[];
    shown_result: string | null;
  };
  latest_report: string | null;
  join_code: string;
  nonce?: string;
  max_devices: number;
  device_limit_max: number;
  addresses: string[];
  port: number;
  host_id: string;
  discovery_available: boolean;
  max_batch_polls: number;
  supports_append: boolean;
  supports_modes: boolean;
  supports_question_library: boolean;
  supports_history_delete: boolean;
  supports_open_join: boolean;
  supports_rotate_join_code: boolean;
  supports_roster: boolean;
  supports_custom_modes: boolean;
  open_join_remaining_ms: number;
  open_join_until_ms: number | null;
  history_count: number;
  devices: DeviceStatus[];
  roster: RosterConfig;
  active_roster: ActiveRosterState | null;
  custom_modes: CustomMode[];
  cloud_mode: true;
  readonly_stage: boolean;
  ws_url: string;
  stage_share_path?: string;
  user_email?: string | null;
}

export type AuthMethod = "email" | "password";

export interface AuthStatusResponse {
  cloud_mode: true;
  auth_methods: AuthMethod[];
  email_enabled: boolean;
  password_configured: boolean;
  authenticated: boolean;
  user_email: string | null;
}

export interface SessionContext {
  roomId: string;
  userId: string | null;
  email: string | null;
  authType: "email" | "password" | "local";
}

export interface ReportQuestion {
  id: string;
  title: string;
  options: string[];
  counts: number[];
  total: number;
  mode: PollMode;
  mode_meta?: CustomModeSpec | null;
  correct_choice: number | null;
  mode_summary: ModeSummary;
}

export interface PollReportSummary {
  cursor: number;
  id: string;
  title: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  question_count: number;
  participants: number;
  total_votes: number;
  roster_summary?: string;
}

export interface PollReportDetail {
  id: string;
  title: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  question_count: number;
  participants: number;
  total_votes: number;
  roster_summary?: string;
  questions: ReportQuestion[];
}

export interface LibraryQuestion {
  id: string;
  title: string;
  options: string[];
  mode: PollMode;
  mode_meta?: CustomModeSpec | null;
  correct_choice: number | null;
  revision: number;
}

export interface SocketAttachment {
  roomId: string | null;
  deviceId: string | null;
  viewedId: string | null;
  authed: boolean;
  connectedAtMs: number;
  recentMs: number[];
  clientIp?: string;
}

export interface ParsedQuestion {
  title: string;
  optionsJson: string;
  mode: PollMode;
  modeMeta: CustomModeSpec | null;
  modeMetaJson: string | null;
  correctChoice: number | null;
}
