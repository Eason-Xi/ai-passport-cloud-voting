import { EmailDeliveryError, isEmailAuthEnabled, sendOtpEmail } from "./email.js";
import type { AuthMethod, AuthStatusResponse, SessionContext } from "./types.js";
import {
  MAX_ADMIN_BODY_BYTES,
  SESSION_TTL_MS,
  formatReportCsv,
  isEmailAllowed,
  normalizeEmail,
} from "./validation.js";
import { VotingRoom } from "./voting-room.js";

export { VotingRoom };

const SESSION_COOKIE = "gx_session";
const STATIC_FILES = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/style.css",
  "/font-coverage.json",
  "/favicon.ico",
]);

const CSP_HEADER =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'";

function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function buildSessionCookie(token: string, secure: boolean, maxAgeSeconds: number): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function checkSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin === url.origin;
}

function isLocalhost(url: URL): boolean {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
}

function getRoomStub(env: Env): DurableObjectStub<VotingRoom> {
  const roomName = (env.ROOM_NAME || "default").trim() || "default";
  return env.VOTING_ROOM.getByName(roomName);
}

function buildWsUrl(url: URL): string {
  const proto = url.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${url.host}/ws`;
}

function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  return forwarded || "unknown";
}

function getAuthCapabilities(env: Env): {
  emailEnabled: boolean;
  passwordConfigured: boolean;
  authMethods: AuthMethod[];
} {
  const emailEnabled = isEmailAuthEnabled(env);
  const passwordConfigured = Boolean(env.ADMIN_PASSWORD && env.ADMIN_PASSWORD.length >= 4);
  const authMethods: AuthMethod[] = [];
  if (emailEnabled) authMethods.push("email");
  if (passwordConfigured) authMethods.push("password");
  return { emailEnabled, passwordConfigured, authMethods };
}

async function readBoundedJson(request: Request): Promise<Record<string, unknown>> {
  const lenHeader = request.headers.get("Content-Length");
  if (lenHeader) {
    const declared = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_ADMIN_BODY_BYTES) {
      throw new Error("请求体过大");
    }
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_ADMIN_BODY_BYTES) {
    throw new Error("请求体过大");
  }
  const text = new TextDecoder().decode(buf);
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("请求格式无效");
  }
  return parsed as Record<string, unknown>;
}

function jsonNoStore(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

async function resolveAuthSession(
  request: Request,
  url: URL,
  env: Env,
  stub: DurableObjectStub<VotingRoom>,
): Promise<SessionContext | null> {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const token = cookies[SESSION_COOKIE] ?? null;
  if (token) {
    const session = await stub.resolveSession(token);
    if (session) return session;
  }
  if (env.ALLOW_UNAUTHENTICATED_LOCAL === "true" && isLocalhost(url)) {
    return {
      roomId: "default",
      userId: null,
      email: null,
      authType: "local",
    };
  }
  return null;
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  try {
    // 1. 投票器硬件 WebSocket 接入（兼容原有 /ws 协议，由 4 位入场码自动路由至所属会场）
    if (path === "/ws") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const stub = getRoomStub(env);
      return stub.fetch(request);
    }

    // 2. 认证状态 / 邮箱验证码登录 / 密码回退登录 / 登出
    if (path === "/api/auth/status" && request.method === "GET") {
      const stub = getRoomStub(env);
      const { emailEnabled, passwordConfigured, authMethods } = getAuthCapabilities(env);
      const session = await resolveAuthSession(request, url, env, stub);
      const body: AuthStatusResponse = {
        cloud_mode: true,
        auth_methods: authMethods,
        email_enabled: emailEnabled,
        password_configured: passwordConfigured,
        authenticated: Boolean(session),
        user_email: session?.email ?? null,
      };
      return jsonNoStore(body);
    }

    if (path === "/api/auth/email/request" && request.method === "POST") {
      if (!checkSameOrigin(request, url)) {
        return jsonNoStore({ error: "不允许跨站请求" }, 403);
      }
      if (!isEmailAuthEnabled(env)) {
        return jsonNoStore({ error: "服务端尚未开启邮箱验证码登录" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        body = await readBoundedJson(request);
      } catch (err) {
        return jsonNoStore({ error: err instanceof Error ? err.message : "请求格式无效" }, 400);
      }

      let email: string;
      try {
        email = normalizeEmail(body.email);
      } catch (err) {
        return jsonNoStore({ error: err instanceof Error ? err.message : "邮箱格式无效" }, 400);
      }

      if (!isEmailAllowed(email, env.ALLOWED_EMAILS)) {
        return jsonNoStore({ error: "该邮箱暂未在允许登录名单中，请联系站点管理员" }, 403);
      }

      const stub = getRoomStub(env);
      const issued = await stub.issueEmailOtp(email, getClientIp(request));
      if (!issued.ok) {
        return jsonNoStore(
          {
            error: issued.error,
            ...(issued.retryAfterSeconds ? { retry_after_seconds: issued.retryAfterSeconds } : {}),
          },
          issued.status,
        );
      }

      try {
        await sendOtpEmail(env, issued.email, issued.code, url.host);
      } catch (err) {
        await stub.rollbackEmailOtp(issued.email, issued.issuedAtMs);
        if (err instanceof EmailDeliveryError) {
          return jsonNoStore({ error: err.message }, err.status);
        }
        return jsonNoStore({ error: "验证码邮件发送失败，请稍后重试" }, 502);
      }

      return jsonNoStore({
        ok: true,
        email: issued.email,
        expires_in_seconds: issued.expiresInSeconds,
        cooldown_seconds: issued.cooldownSeconds,
      });
    }

    if (path === "/api/auth/email/verify" && request.method === "POST") {
      if (!checkSameOrigin(request, url)) {
        return jsonNoStore({ error: "不允许跨站请求" }, 403);
      }
      if (!isEmailAuthEnabled(env)) {
        return jsonNoStore({ error: "服务端尚未开启邮箱验证码登录" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        body = await readBoundedJson(request);
      } catch (err) {
        return jsonNoStore({ error: err instanceof Error ? err.message : "请求格式无效" }, 400);
      }

      const rawEmail = typeof body.email === "string" ? body.email : "";
      const rawCode = typeof body.code === "string" ? body.code : "";
      const stub = getRoomStub(env);
      const verified = await stub.verifyEmailOtp(rawEmail, rawCode);
      if (!verified.ok) {
        return jsonNoStore({ error: verified.error }, verified.status);
      }

      const cookie = buildSessionCookie(
        verified.token,
        url.protocol === "https:",
        Math.floor(SESSION_TTL_MS / 1000),
      );
      return jsonNoStore({ ok: true, email: verified.email }, 200, { "Set-Cookie": cookie });
    }

    if (path === "/api/auth/login" && request.method === "POST") {
      if (!checkSameOrigin(request, url)) {
        return jsonNoStore({ error: "不允许跨站请求" }, 403);
      }
      const expected = env.ADMIN_PASSWORD;
      if (!expected || expected.length < 4) {
        return jsonNoStore(
          { error: "服务端尚未设置 ADMIN_PASSWORD，请使用邮箱验证码登录或配置管理密码" },
          503,
        );
      }
      let body: Record<string, unknown>;
      try {
        body = await readBoundedJson(request);
      } catch (err) {
        return jsonNoStore({ error: err instanceof Error ? err.message : "请求格式无效" }, 400);
      }
      const password = typeof body.password === "string" ? body.password : "";
      const stub = getRoomStub(env);
      const result = await stub.login(password, expected);
      if (!result.ok) {
        return jsonNoStore({ error: result.error }, result.status);
      }
      const cookie = buildSessionCookie(
        result.token,
        url.protocol === "https:",
        Math.floor(SESSION_TTL_MS / 1000),
      );
      return jsonNoStore({ ok: true }, 200, { "Set-Cookie": cookie });
    }

    if (path === "/api/auth/logout" && request.method === "POST") {
      if (!checkSameOrigin(request, url)) {
        return jsonNoStore({ error: "不允许跨站请求" }, 403);
      }
      const cookies = parseCookies(request.headers.get("Cookie"));
      const stub = getRoomStub(env);
      await stub.logout(cookies[SESSION_COOKIE] ?? null);
      const expired = buildSessionCookie("", url.protocol === "https:", 0);
      return jsonNoStore({ ok: true }, 200, { "Set-Cookie": expired });
    }

    // 3. 主持台状态（支持已登录用户独立会场，或携带合法只读 stage_token 的投屏大屏）
    if (path === "/api/state" && request.method === "GET") {
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      const stageToken = url.searchParams.get("stage_token");

      if (stageToken) {
        const tokenRoomId = await stub.resolveStageToken(stageToken);
        if (tokenRoomId) {
          // 如果是本人已登录会场的大屏链接，允许完整控场；否则为严格只读投屏
          const isOwnRoom = Boolean(session && session.roomId === tokenRoomId);
          const state = await stub.getHostState(tokenRoomId, buildWsUrl(url), !isOwnRoom);
          return jsonNoStore(state);
        }
        return jsonNoStore({ error: "大屏链接已失效，请重新复制或登录主持台", auth_required: true }, 401);
      }

      if (session) {
        const state = await stub.getHostState(session.roomId, buildWsUrl(url), false);
        return jsonNoStore(state);
      }

      return jsonNoStore({ error: "请先登录主持台", auth_required: true }, 401);
    }

    // 4. 其余管理端只读接口（严格按当前 Session 所属 roomId 隔离）
    if (path === "/api/question_library" && request.method === "GET") {
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      if (!session) {
        return jsonNoStore({ error: "请先登录主持台", auth_required: true }, 401);
      }
      return jsonNoStore(await stub.getQuestionLibrary(session.roomId));
    }

    if (path === "/api/history" && request.method === "GET") {
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      if (!session) {
        return jsonNoStore({ error: "请先登录主持台", auth_required: true }, 401);
      }
      const beforeRaw = url.searchParams.get("before");
      let before: number | null = null;
      if (beforeRaw !== null) {
        if (!/^[1-9][0-9]{0,18}$/.test(beforeRaw)) {
          return new Response("历史分页编号无效", { status: 400 });
        }
        const parsed = Number(beforeRaw);
        if (!Number.isSafeInteger(parsed)) {
          return new Response("历史分页编号无效", { status: 400 });
        }
        before = parsed;
      }
      return jsonNoStore(await stub.getHistory(session.roomId, before));
    }

    const historyCsvMatch = path.match(/^\/api\/history\/([0-9a-f]+)\/csv$/);
    if (historyCsvMatch && request.method === "GET") {
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      if (!session) {
        return jsonNoStore({ error: "请先登录主持台", auth_required: true }, 401);
      }
      const report = await stub.getReport(session.roomId, historyCsvMatch[1]);
      if (!report) {
        return new Response("找不到已结束的投票", { status: 404 });
      }
      return new Response(formatReportCsv(report), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="vote-${report.id}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const historyDetailMatch = path.match(/^\/api\/history\/([0-9a-f]+)$/);
    if (historyDetailMatch && request.method === "GET") {
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      if (!session) {
        return jsonNoStore({ error: "请先登录主持台", auth_required: true }, 401);
      }
      const report = await stub.getReport(session.roomId, historyDetailMatch[1]);
      if (!report) {
        return new Response("找不到已结束的投票", { status: 404 });
      }
      return jsonNoStore(report);
    }

    // 5. 主持台写操作接口（严格绑定 Session roomId 与该房间独立 Nonce）
    const actionMatch = path.match(/^\/api\/([a-z_]+)$/);
    if (actionMatch && request.method === "POST") {
      if (!checkSameOrigin(request, url)) {
        return jsonNoStore({ error: "不允许跨站请求" }, 403);
      }
      const stub = getRoomStub(env);
      const session = await resolveAuthSession(request, url, env, stub);
      if (!session) {
        return jsonNoStore({ error: "主持会话失效，请重新登录", auth_required: true }, 401);
      }
      const nonce = request.headers.get("X-Host-Nonce");
      if (!(await stub.verifyNonce(session.roomId, nonce))) {
        return jsonNoStore({ error: "主持会话失效，请刷新页面" }, 403);
      }
      let body: Record<string, unknown>;
      try {
        body = await readBoundedJson(request);
      } catch (err) {
        return jsonNoStore({ error: err instanceof Error ? err.message : "请求格式无效" }, 400);
      }
      const result = await stub.handleAdminAction(session.roomId, actionMatch[1], body);
      if ("error" in result) {
        return jsonNoStore({ error: result.error }, result.status);
      }
      return jsonNoStore(result);
    }

    // 6. 静态前端资源（附加安全头）
    if ((request.method === "GET" || request.method === "HEAD") && STATIC_FILES.has(path)) {
      const assetResp = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResp.headers);
      headers.set("Content-Security-Policy", CSP_HEADER);
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "same-origin");
      return new Response(assetResp.body, {
        status: assetResp.status,
        statusText: assetResp.statusText,
        headers,
      });
    }

    return new Response("Not Found", { status: 404 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ message: "unhandled worker error", path, method: request.method, error: message }));
    if (message.includes("does not implement the method")) {
      return jsonNoStore({ error: "云端服务正在完成热更新，请几秒后重试" }, 503);
    }
    return jsonNoStore({ error: "服务内部异常，请稍后重试" }, 500);
  }
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
