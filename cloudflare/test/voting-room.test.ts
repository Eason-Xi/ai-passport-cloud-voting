import { env, exports as workerExports } from "cloudflare:workers";
import { evictDurableObject, reset, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendOtpEmail } from "../src/email.js";
import { handleRequest } from "../src/index.js";

const ORIGIN = "https://gongxuan-vote.example.workers.dev";
const PASSWORD = "test-admin-password-2026";

async function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  return workerExports.default.fetch(new Request(`${ORIGIN}${path}`, init));
}

async function loginAdmin(): Promise<{ cookie: string; nonce: string; joinCode: string; stagePath: string }> {
  const loginResp = await workerFetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(loginResp.status).toBe(200);
  const setCookie = loginResp.headers.get("Set-Cookie") ?? "";
  const match = setCookie.match(/gx_session=[0-9a-f]{64}/);
  expect(match).not.toBeNull();
  const cookie = match![0];

  const stateResp = await workerFetch("/api/state", { headers: { Cookie: cookie } });
  expect(stateResp.status).toBe(200);
  const state = (await stateResp.json()) as {
    nonce: string;
    join_code: string;
    stage_share_path: string;
    cloud_mode: boolean;
    readonly_stage: boolean;
    ws_url: string;
  };
  expect(state.cloud_mode).toBe(true);
  expect(state.readonly_stage).toBe(false);
  expect(state.ws_url).toBe("wss://gongxuan-vote.example.workers.dev/ws");
  return {
    cookie,
    nonce: state.nonce,
    joinCode: state.join_code,
    stagePath: state.stage_share_path,
  };
}

async function adminPost(cookie: string, nonce: string, action: string, body: unknown): Promise<Response> {
  return workerFetch(`/api/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-Host-Nonce": nonce,
      Origin: ORIGIN,
    },
    body: JSON.stringify(body),
  });
}

class DeviceClient {
  readonly ws: WebSocket;
  private readonly queue: string[] = [];
  private waiters: Array<(msg: string) => void> = [];
  closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : "";
      const waiter = this.waiters.shift();
      if (waiter) waiter(text);
      else this.queue.push(text);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
    });
  }

  static async connect(): Promise<DeviceClient> {
    const resp = await workerFetch("/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(resp.status).toBe(101);
    expect(resp.webSocket).toBeDefined();
    return new DeviceClient(resp.webSocket!);
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  async nextJson<T = Record<string, unknown>>(timeoutMs = 2000): Promise<T> {
    if (this.queue.length > 0) {
      return JSON.parse(this.queue.shift()!) as T;
    }
    const raw = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket message timeout")), timeoutMs);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    return JSON.parse(raw) as T;
  }

  close(): void {
    try {
      this.ws.close(1000, "test done");
    } catch {
      // ignore
    }
  }
}

describe("共选 Cloudflare Workers + Durable Objects 主持台", () => {
  afterEach(async () => {
    await reset();
  });

  it("保护管理接口、支持只读大屏令牌并抵御跨站与缺 Nonce 请求", async () => {
    const unauthState = await workerFetch("/api/state");
    expect(unauthState.status).toBe(401);
    expect(await unauthState.json()).toMatchObject({ auth_required: true });

    const wrongLogin = await workerFetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    expect(wrongLogin.status).toBe(401);

    const { cookie, nonce, stagePath } = await loginAdmin();

    // 缺少 X-Host-Nonce 应被 403 拦截
    const missingNonce = await workerFetch("/api/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({ title: "测试", options: ["甲", "乙"] }),
    });
    expect(missingNonce.status).toBe(403);

    // 跨站 Origin 应被 403 拦截
    const evilOrigin = await workerFetch("/api/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "X-Host-Nonce": nonce,
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({ title: "测试", options: ["甲", "乙"] }),
    });
    expect(evilOrigin.status).toBe(403);

    // 只读大屏令牌免登录读取状态，但不暴露 nonce
    const stageToken = new URL(stagePath, ORIGIN).searchParams.get("stage_token")!;
    const stageResp = await workerFetch(`/api/state?stage_token=${encodeURIComponent(stageToken)}`);
    expect(stageResp.status).toBe(200);
    const stageState = (await stageResp.json()) as Record<string, unknown>;
    expect(stageState.readonly_stage).toBe(true);
    expect(stageState.nonce).toBeUndefined();
    expect(stageState.stage_share_path).toBeUndefined();

    // 退出登录后原 Cookie 失效
    const logoutResp = await workerFetch("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
    expect(logoutResp.status).toBe(200);
    const afterLogout = await workerFetch("/api/state", { headers: { Cookie: cookie } });
    expect(afterLogout.status).toBe(401);
  });

  it("完整覆盖批量四模式发题、首票锁定、追加题、归档导出、题库及 DO 驱逐持久化", async () => {
    const { cookie, nonce, joinCode } = await loginAdmin();

    // 非法字库字符被拒
    const emojiResp = await adminPost(cookie, nonce, "create", {
      title: "喜欢😀吗",
      options: ["喜欢", "一般"],
    });
    expect(emojiResp.status).toBe(400);
    expect((await emojiResp.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining("字库暂不支持"),
    });

    // 连接 2 台投票器（含错码拒收测试）
    const badDev = await DeviceClient.connect();
    badDev.sendJson({ v: 1, type: "hello", device_id: "aabbcc000099", code: joinCode === "0000" ? "1111" : "0000" });
    const badReply = await badDev.nextJson<{ type: string; message: string }>();
    expect(badReply.type).toBe("error");
    expect(badReply.message).toContain("入场码");
    badDev.close();

    const dev1 = await DeviceClient.connect();
    const dev2 = await DeviceClient.connect();
    dev1.sendJson({ v: 1, type: "hello", device_id: "aabbcc000001", code: joinCode });
    dev2.sendJson({ v: 1, type: "hello", device_id: "aabbcc000002", code: joinCode });
    expect((await dev1.nextJson<{ poll: unknown }>()).poll).toBeNull();
    expect((await dev2.nextJson<{ poll: unknown }>()).poll).toBeNull();

    // 发起 4 题混合模式批量投票
    const batchResp = await adminPost(cookie, nonce, "create_batch", {
      questions: [
        { title: "=活动地点", options: ["公园", "博物馆"], mode: "single" },
        { title: "是否通过预算", mode: "approval" },
        { title: "整体满意度", mode: "rating" },
        { title: "哪种是水果", options: ["苹果", "白菜"], mode: "quiz", correct_choice: 0 },
      ],
    });
    expect(batchResp.status).toBe(200);
    expect(await batchResp.json()).toEqual({ ok: true, pushed_to: 2 });

    const snap1 = await dev1.nextJson<{ poll: { id: string; batch: { index: number; count: number; answered: number } } }>();
    const snap2 = await dev2.nextJson<{ poll: { id: string } }>();
    expect(snap1.poll.batch).toEqual({ index: 1, count: 4, answered: 0 });
    expect(snap2.poll.id).toBe(snap1.poll.id);

    const state1 = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      batch: { id: string; polls: Array<{ id: string }> };
    };
    const [q1, q2, q3, q4] = state1.batch.polls.map((p) => p.id);

    // 跳题提交应被拒绝
    dev1.sendJson({ v: 1, type: "vote", poll_id: q2, choice: 0 });
    const skipErr = await dev1.nextJson<{ type: string; message: string }>();
    expect(skipErr.type).toBe("error");
    expect(skipErr.message).toContain("上一题");
    await dev1.nextJson(); // 紧随其后的状态快照

    // dev1 顺序答完前 4 题，并测首票锁定 + 幂等重试
    dev1.sendJson({ v: 1, type: "vote", poll_id: q1, choice: 1 });
    const afterQ1 = await dev1.nextJson<{ poll: { id: string; batch: { index: number; answered: number } } }>();
    expect(afterQ1.poll.id).toBe(q2);
    expect(afterQ1.poll.batch.answered).toBe(1);

    // 幂等重发原选择允许通过
    dev1.sendJson({ v: 1, type: "vote", poll_id: q1, choice: 1 });
    const idempotent = await dev1.nextJson<{ type: string }>();
    expect(idempotent.type).toBe("state");

    // 改选原题应被锁定拒绝
    dev1.sendJson({ v: 1, type: "vote", poll_id: q1, choice: 0 });
    const lockErr = await dev1.nextJson<{ type: string; message: string }>();
    expect(lockErr.type).toBe("error");
    expect(lockErr.message).toContain("锁定");
    await dev1.nextJson();

    dev1.sendJson({ v: 1, type: "vote", poll_id: q2, choice: 0 });
    await dev1.nextJson();
    dev1.sendJson({ v: 1, type: "vote", poll_id: q3, choice: 4 });
    await dev1.nextJson();
    dev1.sendJson({ v: 1, type: "vote", poll_id: q4, choice: 0 });
    const doneAll = await dev1.nextJson<{ poll: { batch: { answered: number; count: number } } }>();
    expect(doneAll.poll.batch.answered).toBe(4);

    // 收票中追加第 5 题（测幂等重试）
    const appendBody = {
      batch_id: q1,
      question_id: "0123456789abcdef",
      title: "临时加题",
      options: ["同意", "不同意"],
      mode: "single",
    };
    const appResp1 = await adminPost(cookie, nonce, "append_question", appendBody);
    expect(appResp1.status).toBe(200);
    const appResp2 = await adminPost(cookie, nonce, "append_question", appendBody);
    expect(appResp2.status).toBe(200);

    const dev1NewQ = await dev1.nextJson<{ poll: { id: string; batch: { index: number; count: number } } }>();
    expect(dev1NewQ.poll.id).toBe("0123456789abcdef");
    expect(dev1NewQ.poll.batch.count).toBe(5);
    await dev1.nextJson(); // 第二次幂等广播
    await dev2.nextJson();
    await dev2.nextJson();

    // 题库保存与乐观锁校验 + 设备备注
    expect((await adminPost(cookie, nonce, "alias", { device_id: "aabbcc000001", alias: "1号评委" })).status).toBe(200);
    const libId = "fedcba9876543210";
    expect(
      (await adminPost(cookie, nonce, "library_save", { id: libId, revision: null, title: "常驻题", options: ["好", "不好"], mode: "single" })).status,
    ).toBe(200);
    expect(
      (await adminPost(cookie, nonce, "library_save", { id: libId, revision: 1, title: "常驻题新版", options: ["好", "不好"], mode: "single" })).status,
    ).toBe(200);
    // 旧 revision 应报冲突
    const conflictResp = await adminPost(cookie, nonce, "library_save", {
      id: libId,
      revision: 1,
      title: "冲突覆盖",
      options: ["好", "不好"],
      mode: "single",
    });
    expect(conflictResp.status).toBe(400);

    // 公布结果并检查设备收到统计 + 切题
    expect((await adminPost(cookie, nonce, "publish", { poll_id: q1 })).status).toBe(200);
    const pub1 = await dev1.nextJson<{ poll: { phase: string; counts: number[]; total: number; batch: { next: string } } }>();
    expect(pub1.poll.phase).toBe("published");
    expect(pub1.poll.counts).toEqual([0, 1]);
    expect(pub1.poll.total).toBe(1);
    expect(pub1.poll.batch.next).toBe(q2);
    await dev2.nextJson();

    // 驱逐 Durable Object 模拟休眠/重启，验证 SQLite 状态与 Session 完全保留
    const stub = env.VOTING_ROOM.getByName("default");
    await evictDurableObject(stub);

    const afterEvict = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      devices: Array<{ id: string; alias: string; online: boolean }>;
      history_count: number;
    };
    expect(afterEvict.history_count).toBe(1);
    expect(afterEvict.devices.find((d) => d.id === "aabbcc000001")?.alias).toBe("1号评委");

    // 检查 CSV 导出包含 UTF-8 BOM（EF BB BF）、公式转义与模式统计
    const csvResp = await workerFetch(`/api/history/${q1}/csv`, { headers: { Cookie: cookie } });
    expect(csvResp.status).toBe(200);
    const csvBytes = new Uint8Array(await csvResp.arrayBuffer());
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder("utf-8").decode(csvBytes);
    expect(csvText).toContain("'=活动地点");
    expect(csvText).toContain("平均 5.00 分");
    expect(csvText).toContain("答对 1 人");

    // 更换入场码（4 位纯数字）
    const rotateResp = await adminPost(cookie, nonce, "rotate_join_code", {});
    expect(rotateResp.status).toBe(200);
    const rotated = (await rotateResp.json()) as { join_code: string };
    expect(rotated.join_code).toMatch(/^[0-9]{4}$/);

    // 删除历史记录
    expect((await adminPost(cookie, nonce, "history_delete", { batch_id: q1 })).status).toBe(200);
    const histAfterDel = (await (await workerFetch("/api/history", { headers: { Cookie: cookie } })).json()) as {
      reports: unknown[];
    };
    expect(histAfterDel.reports).toEqual([]);

    dev1.close();
    dev2.close();
  });

  it("支持定时截止 Alarm 自动收票并归档，且能正确切换回手动截止", async () => {
    const { cookie, nonce, joinCode } = await loginAdmin();
    const dev = await DeviceClient.connect();
    dev.sendJson({ v: 1, type: "hello", device_id: "aabbcc000010", code: joinCode });
    await dev.nextJson();

    const startResp = await adminPost(cookie, nonce, "create", {
      title: "限时快投",
      options: ["A", "B"],
      duration_seconds: 60,
    });
    expect(startResp.status).toBe(200);
    const opened = await dev.nextJson<{ poll: { id: string; phase: string; remaining_ms: number } }>();
    expect(opened.poll.phase).toBe("open");
    expect(opened.poll.remaining_ms).toBeGreaterThan(0);

    // 改回手动截止会取消 Alarm
    const toManual = await adminPost(cookie, nonce, "deadline", {
      poll_id: opened.poll.id,
      deadline_at_ms: null,
    });
    expect(toManual.status).toBe(200);
    const manualSnap = await dev.nextJson<{ poll: { remaining_ms?: number } }>();
    expect(manualSnap.poll.remaining_ms).toBeUndefined();

    // 再设一个 80ms 后到期的截止时间，验证 Durable Object Alarm 准时自动触发、关闭收票并推送给在线设备
    const stub = env.VOTING_ROOM.getByName("default");
    const shortDeadline = Date.now() + 80;
    const setShort = await adminPost(cookie, nonce, "deadline", {
      poll_id: opened.poll.id,
      deadline_at_ms: shortDeadline,
    });
    expect(setShort.status).toBe(200);
    await dev.nextJson();

    const closedSnap = await dev.nextJson<{ poll: { phase: string; remaining_ms?: number } }>(3000);
    expect(closedSnap.poll.phase).toBe("closed");
    expect(closedSnap.poll.remaining_ms).toBeUndefined();
    // 截止完成后不再残留待执行 Alarm
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    // 截止后迟到投票应被拒
    dev.sendJson({ v: 1, type: "vote", poll_id: opened.poll.id, choice: 0 });
    const lateErr = await dev.nextJson<{ type: string; message: string }>();
    expect(lateErr.type).toBe("error");
    expect(lateErr.message).toContain("截止");

    dev.close();
  });

  it("支持邮箱 OTP 发码、防刷冷却、5 次错码作废、发信失败回滚、白名单与双发信后端", async () => {
    // 默认无发信配置时，auth/status 仅开放密码模式
    const statusPwdOnly = (await (await workerFetch("/api/auth/status")).json()) as {
      email_enabled: boolean;
      password_configured: boolean;
      auth_methods: string[];
    };
    expect(statusPwdOnly.email_enabled).toBe(false);
    expect(statusPwdOnly.password_configured).toBe(true);
    expect(statusPwdOnly.auth_methods).toEqual(["password"]);

    const sentEmails: Array<{ to: string; subject: string; text: string; html: string }> = [];
    let failMode: "none" | "plan_restricted" = "none";
    const mockEmailBinding: SendEmail = {
      async send(msg) {
        if (failMode === "plan_restricted") {
          throw new Error("E_RECIPIENT_PLAN_RESTRICTED: recipient must be verified");
        }
        const builder = msg as EmailMessageBuilder;
        sentEmails.push({
          to: String(builder.to),
          subject: builder.subject,
          text: builder.text ?? "",
          html: builder.html ?? "",
        });
        return { messageId: `msg_${sentEmails.length}` };
      },
    };

    const emailEnv: Env = {
      ...env,
      EMAIL: mockEmailBinding,
      EMAIL_FROM: "noreply@example.com",
      EMAIL_FROM_NAME: "共选云投测试",
    };

    const emailFetch = (path: string, init?: RequestInit, customEnv: Env = emailEnv) =>
      handleRequest(new Request(`${ORIGIN}${path}`, init), customEnv);

    // 启用邮箱绑定后，auth/status 同时开放 email 与 password
    const statusBoth = (await (await emailFetch("/api/auth/status")).json()) as {
      email_enabled: boolean;
      auth_methods: string[];
    };
    expect(statusBoth.email_enabled).toBe(true);
    expect(statusBoth.auth_methods).toEqual(["email", "password"]);

    // 白名单拦截测试
    const restrictedEnv: Env = { ...emailEnv, ALLOWED_EMAILS: "vip@example.com, @corp.test" };
    const blockedResp = await emailFetch(
      "/api/auth/email/request",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.10" },
        body: JSON.stringify({ email: "outsider@other.test" }),
      },
      restrictedEnv,
    );
    expect(blockedResp.status).toBe(403);

    // 发信遇到 Workers Free 限制时返回 403 中文提示并回滚冷却，允许立即重试
    failMode = "plan_restricted";
    const restrictedDelivery = await emailFetch("/api/auth/email/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.11" },
      body: JSON.stringify({ email: "Alice@Example.com" }),
    });
    expect(restrictedDelivery.status).toBe(403);
    expect(((await restrictedDelivery.json()) as { error: string }).error).toContain("已验证邮箱");

    // 恢复正常发信后，无需等待 60s 即可成功发码
    failMode = "none";
    const req1 = await emailFetch("/api/auth/email/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.11" },
      body: JSON.stringify({ email: "  Alice@Example.com  " }),
    });
    expect(req1.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].to).toBe("alice@example.com");
    const codeMatch = sentEmails[0].subject.match(/([0-9]{6})/);
    expect(codeMatch).not.toBeNull();
    const otpCode = codeMatch![1];
    expect(sentEmails[0].text).toContain(otpCode);
    expect(sentEmails[0].html).toContain(otpCode);

    // 立即重发触发 60 秒防刷冷却
    const cooldownResp = await emailFetch("/api/auth/email/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.11" },
      body: JSON.stringify({ email: "alice@example.com" }),
    });
    expect(cooldownResp.status).toBe(429);
    const cooldownBody = (await cooldownResp.json()) as { retry_after_seconds: number };
    expect(cooldownBody.retry_after_seconds).toBeGreaterThan(0);

    // 连续 5 次输错验证码立即作废
    const wrongCode = otpCode === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      const badVerify = await emailFetch("/api/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email: "alice@example.com", code: wrongCode }),
      });
      expect(badVerify.status).toBe(401);
    }
    // 第 5 次错误作废后，原本正确的验证码也不再有效
    const afterExhaust = await emailFetch("/api/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ email: "alice@example.com", code: otpCode }),
    });
    expect(afterExhaust.status).toBe(401);

    // 另一邮箱正常发码、登录并防重放
    const req2 = await emailFetch("/api/auth/email/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.12" },
      body: JSON.stringify({ email: "bob@example.com" }),
    });
    expect(req2.status).toBe(200);
    const bobCode = sentEmails[1].subject.match(/([0-9]{6})/)![1];

    const verifyOk = await emailFetch("/api/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ email: "bob@example.com", code: bobCode }),
    });
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.headers.get("Set-Cookie")).toMatch(/gx_session=[0-9a-f]{64}/);

    // 同一验证码不可重放
    const replay = await emailFetch("/api/auth/email/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ email: "bob@example.com", code: bobCode }),
    });
    expect(replay.status).toBe(401);

    // 验证 Resend HTTP API 发信分支
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "resend_123" }), { status: 200 }),
    );
    try {
      const resendRes = await sendOtpEmail(
        { ...env, RESEND_API_KEY: "re_test_token", EMAIL_FROM: "noreply@example.com" },
        "carol@example.com",
        "654321",
        "vote.example.com",
      );
      expect(resendRes).toEqual({ provider: "resend", messageId: "resend_123" });
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://api.resend.com/emails",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ Authorization: "Bearer re_test_token" }),
        }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("多用户独立会场完全隔离，支持同一硬件投票器按 4 位入场码无缝切换会场、防爆破限流与并发定时截止", async () => {
    const sentCodes = new Map<string, string>();
    const emailEnv: Env = {
      ...env,
      EMAIL: {
        async send(msg) {
          const builder = msg as EmailMessageBuilder;
          const code = builder.subject.match(/([0-9]{6})/)![1];
          sentCodes.set(String(builder.to), code);
          return { messageId: "ok" };
        },
      },
      EMAIL_FROM: "noreply@example.com",
    };

    const emailFetch = (path: string, init?: RequestInit) =>
      handleRequest(new Request(`${ORIGIN}${path}`, init), emailEnv);

    async function loginByEmail(email: string, ip: string) {
      const reqResp = await emailFetch("/api/auth/email/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": ip },
        body: JSON.stringify({ email }),
      });
      expect(reqResp.status).toBe(200);
      const code = sentCodes.get(email.toLowerCase())!;
      const verifyResp = await emailFetch("/api/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email, code }),
      });
      expect(verifyResp.status).toBe(200);
      const cookie = verifyResp.headers.get("Set-Cookie")!.match(/gx_session=[0-9a-f]{64}/)![0];
      const stateResp = await emailFetch("/api/state", { headers: { Cookie: cookie } });
      expect(stateResp.status).toBe(200);
      const state = (await stateResp.json()) as {
        nonce: string;
        join_code: string;
        host_id: string;
        stage_share_path: string;
        user_email: string;
      };
      return { cookie, ...state };
    }

    const alice = await loginByEmail("alice@example.com", "198.51.100.1");
    const bob = await loginByEmail("bob@example.com", "198.51.100.2");

    expect(alice.user_email).toBe("alice@example.com");
    expect(bob.user_email).toBe("bob@example.com");
    expect(alice.join_code).toMatch(/^[0-9]{4}$/);
    expect(bob.join_code).toMatch(/^[0-9]{4}$/);
    expect(alice.join_code).not.toBe(bob.join_code);
    expect(alice.host_id).not.toBe(bob.host_id);
    expect(alice.nonce).not.toBe(bob.nonce);
    expect(alice.stage_share_path).not.toBe(bob.stage_share_path);

    // 同一题库 ID 在两个会场互不冲突且各自隔离
    const sharedLibId = "1111222233334444";
    expect(
      (await adminPost(alice.cookie, alice.nonce, "library_save", {
        id: sharedLibId,
        revision: null,
        title: "爱丽丝题库题",
        options: ["一", "二"],
        mode: "single",
      })).status,
    ).toBe(200);
    expect(
      (await adminPost(bob.cookie, bob.nonce, "library_save", {
        id: sharedLibId,
        revision: null,
        title: "鲍勃题库题",
        options: ["甲", "乙"],
        mode: "single",
      })).status,
    ).toBe(200);

    const aliceLib = (await (await emailFetch("/api/question_library", { headers: { Cookie: alice.cookie } })).json()) as {
      questions: Array<{ title: string }>;
    };
    const bobLib = (await (await emailFetch("/api/question_library", { headers: { Cookie: bob.cookie } })).json()) as {
      questions: Array<{ title: string }>;
    };
    expect(aliceLib.questions.map((q) => q.title)).toEqual(["爱丽丝题库题"]);
    expect(bobLib.questions.map((q) => q.title)).toEqual(["鲍勃题库题"]);

    // 跨会场 Nonce 不可混用
    const crossNonce = await adminPost(bob.cookie, alice.nonce, "create", {
      title: "越权发题",
      options: ["A", "B"],
    });
    expect(crossNonce.status).toBe(403);

    // 同一实体投票器先用 Alice 的入场码接入 Alice 会场
    const devA = await DeviceClient.connect();
    devA.sendJson({ v: 1, type: "hello", device_id: "aabbcc112233", code: alice.join_code });
    expect((await devA.nextJson<{ poll: unknown }>()).poll).toBeNull();

    // Alice 发题、备注设备，仅推给 Alice 会场设备
    expect((await adminPost(alice.cookie, alice.nonce, "alias", { device_id: "aabbcc112233", alias: "A场1号机" })).status).toBe(200);
    const aliceStart = await adminPost(alice.cookie, alice.nonce, "create", {
      title: "爱丽丝专属投票",
      options: ["方案一", "方案二"],
    });
    expect(aliceStart.status).toBe(200);
    expect(await aliceStart.json()).toEqual({ ok: true, pushed_to: 1 });
    const devSnapA = await devA.nextJson<{ poll: { id: string; title: string } }>();
    expect(devSnapA.poll.title).toBe("爱丽丝专属投票");

    // 投票器在 Alice 会场投票并公布归档
    devA.sendJson({ v: 1, type: "vote", poll_id: devSnapA.poll.id, choice: 0 });
    await devA.nextJson();
    expect((await adminPost(alice.cookie, alice.nonce, "publish", { poll_id: devSnapA.poll.id })).status).toBe(200);
    await devA.nextJson();

    // Bob 无法查看、下载或删除 Alice 的投票历史
    const bobStateBefore = (await (await emailFetch("/api/state", { headers: { Cookie: bob.cookie } })).json()) as {
      poll: unknown;
      devices: unknown[];
      history_count: number;
    };
    expect(bobStateBefore.poll).toBeNull();
    expect(bobStateBefore.devices).toEqual([]);
    expect(bobStateBefore.history_count).toBe(0);
    expect((await emailFetch(`/api/history/${devSnapA.poll.id}`, { headers: { Cookie: bob.cookie } })).status).toBe(404);
    expect((await emailFetch(`/api/history/${devSnapA.poll.id}/csv`, { headers: { Cookie: bob.cookie } })).status).toBe(404);
    expect((await adminPost(bob.cookie, bob.nonce, "history_delete", { batch_id: devSnapA.poll.id })).status).toBe(400);

    // 即使 Bob 已登录自己的账号，访问 Alice 的大屏分享令牌也严格保持只读且隐藏 Alice 的 nonce 与备注
    const aliceStageToken = new URL(alice.stage_share_path, ORIGIN).searchParams.get("stage_token")!;
    const bobViewAliceStage = (await (
      await emailFetch(`/api/state?stage_token=${encodeURIComponent(aliceStageToken)}`, {
        headers: { Cookie: bob.cookie },
      })
    ).json()) as {
      readonly_stage: boolean;
      nonce?: string;
      join_code: string;
      devices: Array<{ alias: string }>;
    };
    expect(bobViewAliceStage.readonly_stage).toBe(true);
    expect(bobViewAliceStage.nonce).toBeUndefined();
    expect(bobViewAliceStage.join_code).toBe(alice.join_code);
    expect(bobViewAliceStage.devices[0]?.alias).toBe("");

    // 同一台实体投票器改用 Bob 的 4 位入场码切入 Bob 会场
    const devB = await DeviceClient.connect();
    devB.sendJson({ v: 1, type: "hello", device_id: "aabbcc112233", code: bob.join_code });
    expect((await devB.nextJson<{ poll: unknown }>()).poll).toBeNull();

    // 验证 4 位入场码 WebSocket 错码防爆破限流（同一 IP 超过 15 次错误后直接拦截）
    for (let i = 0; i < 16; i += 1) {
      const probeResp = await handleRequest(
        new Request(`${ORIGIN}/ws`, { headers: { Upgrade: "websocket", "CF-Connecting-IP": "198.51.100.99" } }),
        emailEnv,
      );
      expect(probeResp.status).toBe(101);
      const ws = probeResp.webSocket!;
      ws.accept();
      const replyPromise = new Promise<{ type: string; message: string }>((resolve) => {
        ws.addEventListener("message", (ev) => resolve(JSON.parse(String(ev.data)) as { type: string; message: string }), { once: true });
      });
      const invalidCode = alice.join_code === "9999" || bob.join_code === "9999" ? "8888" : "9999";
      ws.send(JSON.stringify({ v: 1, type: "hello", device_id: "aabbcc999999", code: invalidCode }));
      const reply = await replyPromise;
      if (i < 15) {
        expect(reply.message).toContain("入场码");
      } else {
        expect(reply.message).toContain("频繁");
      }
      ws.close();
    }

    // 并发测试两会场不同截止时刻的全局 Alarm 调度：Alice 80ms 后截止，Bob 260ms 后截止
    const devA2 = await DeviceClient.connect();
    devA2.sendJson({ v: 1, type: "hello", device_id: "aabbcc445566", code: alice.join_code });
    await devA2.nextJson();

    const now = Date.now();
    expect(
      (await adminPost(alice.cookie, alice.nonce, "create", {
        title: "爱丽丝限时题",
        options: ["早", "晚"],
        deadline_at_ms: now + 80,
      })).status,
    ).toBe(200);
    expect(
      (await adminPost(bob.cookie, bob.nonce, "create", {
        title: "鲍勃限时题",
        options: ["红", "蓝"],
        deadline_at_ms: now + 260,
      })).status,
    ).toBe(200);

    const aOpen = await devA2.nextJson<{ poll: { phase: string } }>();
    const bOpen = await devB.nextJson<{ poll: { phase: string; title: string } }>();
    expect(aOpen.poll.phase).toBe("open");
    expect(bOpen.poll.title).toBe("鲍勃限时题");

    // 先触发 Alice 自动截止，紧接着自动续约 Alarm 触发 Bob 自动截止
    const aClosed = await devA2.nextJson<{ poll: { phase: string } }>(3000);
    expect(aClosed.poll.phase).toBe("closed");

    const bClosed = await devB.nextJson<{ poll: { phase: string } }>(3000);
    expect(bClosed.poll.phase).toBe("closed");

    const stub = env.VOTING_ROOM.getByName("default");
    expect(await runDurableObjectAlarm(stub)).toBe(false);

    // 驱逐 Durable Object 后，两用户的会话、备注、历史、题库均完整保留
    await evictDurableObject(stub);
    const aliceAfter = (await (await emailFetch("/api/state", { headers: { Cookie: alice.cookie } })).json()) as {
      user_email: string;
      history_count: number;
      devices: Array<{ id: string; alias: string }>;
    };
    const bobAfter = (await (await emailFetch("/api/state", { headers: { Cookie: bob.cookie } })).json()) as {
      user_email: string;
      history_count: number;
      devices: Array<{ id: string; alias: string }>;
    };
    expect(aliceAfter.user_email).toBe("alice@example.com");
    expect(aliceAfter.history_count).toBe(2);
    expect(aliceAfter.devices.find((d) => d.id === "aabbcc112233")?.alias).toBe("A场1号机");
    expect(bobAfter.user_email).toBe("bob@example.com");
    expect(bobAfter.history_count).toBe(1);
    expect(bobAfter.devices.find((d) => d.id === "aabbcc112233")?.alias).toBe("");

    devA.close();
    devA2.close();
    devB.close();
  });

  it("支持手动自定义 4 位入场码（含冲突与格式校验）以及踢出在线设备并拦截原码自动重连", async () => {
    const sentCodes = new Map<string, string>();
    const emailEnv: Env = {
      ...env,
      EMAIL: {
        async send(msg) {
          const builder = msg as EmailMessageBuilder;
          const code = builder.subject.match(/([0-9]{6})/)![1];
          sentCodes.set(String(builder.to), code);
          return { messageId: "ok" };
        },
      },
      EMAIL_FROM: "noreply@example.com",
    };

    const emailFetch = (path: string, init?: RequestInit) =>
      handleRequest(new Request(`${ORIGIN}${path}`, init), emailEnv);

    async function loginByEmail(email: string, ip: string) {
      await emailFetch("/api/auth/email/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": ip },
        body: JSON.stringify({ email }),
      });
      const verifyResp = await emailFetch("/api/auth/email/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ORIGIN },
        body: JSON.stringify({ email, code: sentCodes.get(email)! }),
      });
      const cookie = verifyResp.headers.get("Set-Cookie")!.match(/gx_session=[0-9a-f]{64}/)![0];
      const state = (await (await emailFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
        nonce: string;
        join_code: string;
      };
      return { cookie, ...state };
    }

    const alice = await loginByEmail("custom-a@example.com", "203.0.113.51");
    const bob = await loginByEmail("custom-b@example.com", "203.0.113.52");

    // 1. 非法格式拒绝
    expect((await adminPost(alice.cookie, alice.nonce, "rotate_join_code", { code: "123" })).status).toBe(400);
    expect((await adminPost(alice.cookie, alice.nonce, "rotate_join_code", { code: "12ab" })).status).toBe(400);

    // 2. 自定义 4 位码成功
    const setAlice = await adminPost(alice.cookie, alice.nonce, "rotate_join_code", { code: "2026" });
    expect(setAlice.status).toBe(200);
    expect(await setAlice.json()).toEqual({ ok: true, join_code: "2026" });

    // 3. 其他会场自定义同一 4 位码应返回 409 冲突
    const conflictBob = await adminPost(bob.cookie, bob.nonce, "rotate_join_code", { code: "2026" });
    expect(conflictBob.status).toBe(409);

    // 4. Bob 自定义不冲突的 4 位码成功
    expect((await adminPost(bob.cookie, bob.nonce, "rotate_join_code", { code: "8899" })).status).toBe(200);

    // 5. 设备通过自定义入场码 2026 连入 Alice 会场，随后被主持人踢出
    const dev = await DeviceClient.connect();
    dev.sendJson({ v: 1, type: "hello", device_id: "ddeeff001122", code: "2026" });
    expect((await dev.nextJson<{ poll: unknown }>()).poll).toBeNull();
    expect((await adminPost(alice.cookie, alice.nonce, "alias", { device_id: "ddeeff001122", alias: "测试席位" })).status).toBe(200);

    const kickResp = await adminPost(alice.cookie, alice.nonce, "kick", { device_id: "ddeeff001122" });
    expect(kickResp.status).toBe(200);
    const kickedMsg = await dev.nextJson<{ type: string; message: string }>();
    expect(kickedMsg.type).toBe("error");
    expect(kickedMsg.message).toContain("移出会场");
    dev.close();

    // 踢出后设备列表立即清空（释放名额）
    const stateAfterKick = (await (await emailFetch("/api/state", { headers: { Cookie: alice.cookie } })).json()) as {
      devices: unknown[];
    };
    expect(stateAfterKick.devices).toEqual([]);

    // 6. 被踢设备拿着原入场码 2026 尝试自动重连应被拦截
    const retryOld = await DeviceClient.connect();
    retryOld.sendJson({ v: 1, type: "hello", device_id: "ddeeff001122", code: "2026" });
    const blocked = await retryOld.nextJson<{ type: string; message: string }>();
    expect(blocked.type).toBe("error");
    expect(blocked.message).toContain("移出会场");
    retryOld.close();

    // 7. 被踢设备加入其他会场（Bob 的 8899）完全不受影响
    const joinBob = await DeviceClient.connect();
    joinBob.sendJson({ v: 1, type: "hello", device_id: "ddeeff001122", code: "8899" });
    expect((await joinBob.nextJson<{ poll: unknown }>()).poll).toBeNull();
    joinBob.close();

    // 8. Alice 更换新入场码（3036）后，该设备用新码可重新正常加入（且旧备注已被清理）
    expect((await adminPost(alice.cookie, alice.nonce, "rotate_join_code", { code: "3036" })).status).toBe(200);
    const rejoinAlice = await DeviceClient.connect();
    rejoinAlice.sendJson({ v: 1, type: "hello", device_id: "ddeeff001122", code: "3036" });
    expect((await rejoinAlice.nextJson<{ poll: unknown }>()).poll).toBeNull();
    const stateAfterRejoin = (await (await emailFetch("/api/state", { headers: { Cookie: alice.cookie } })).json()) as {
      devices: Array<{ id: string; online: boolean; alias: string }>;
    };
    expect(stateAfterRejoin.devices).toEqual([
      {
        id: "ddeeff001122",
        online: true,
        answered: 0,
        voted: false,
        alias: "",
        eligible: true,
        active_eligible: null,
      },
    ]);
    rejoinAlice.close();
  });

  it("支持发题前选中参与/排除指定/旁观结果配置，发题后严格锁定名单并覆盖全部边界场景", async () => {
    const { cookie, nonce, joinCode, stagePath } = await loginAdmin();

    // 1. 登记 3 台设备：D1 在线、D2 登记后离线（测预选离线设备）、D3 在线
    const d1 = await DeviceClient.connect();
    d1.sendJson({ v: 1, type: "hello", device_id: "aa0000000001", code: joinCode });
    expect((await d1.nextJson<{ poll: unknown }>()).poll).toBeNull();

    const d2Offline = await DeviceClient.connect();
    d2Offline.sendJson({ v: 1, type: "hello", device_id: "aa0000000002", code: joinCode });
    expect((await d2Offline.nextJson<{ poll: unknown }>()).poll).toBeNull();
    d2Offline.close();

    const d3 = await DeviceClient.connect();
    d3.sendJson({ v: 1, type: "hello", device_id: "aa0000000003", code: joinCode });
    expect((await d3.nextJson<{ poll: unknown }>()).poll).toBeNull();

    // 2. 切为「选中参与」但未选任何设备时，发题应被 400 拦截
    expect(
      (await adminPost(cookie, nonce, "roster_config", {
        mode: "selected",
        device_ids: [],
        excluded_see_results: true,
      })).status,
    ).toBe(200);
    const emptySelectedStart = await adminPost(cookie, nonce, "create", {
      title: "空名单测试",
      options: ["A", "B"],
    });
    expect(emptySelectedStart.status).toBe(400);

    // 3. 选中 D1（在线）+ D2（离线）参与，D3 旁观；开启公布结果时旁观机可看结果
    expect(
      (await adminPost(cookie, nonce, "roster_config", {
        mode: "selected",
        device_ids: ["aa0000000001", "aa0000000002"],
        excluded_see_results: true,
      })).status,
    ).toBe(200);

    const start1 = await adminPost(cookie, nonce, "create", {
      title: "指定小组第一轮",
      options: ["赞成", "反对"],
    });
    expect(start1.status).toBe(200);
    // pushed_to 仅统计在线且有参与资格的设备（仅 D1）
    expect(await start1.json()).toEqual({ ok: true, pushed_to: 1 });

    const d1Poll = await d1.nextJson<{ poll: { id: string; title: string } }>();
    expect(d1Poll.poll.title).toBe("指定小组第一轮");

    const d3Standby = await d3.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d3Standby.poll).toBeNull();
    expect(d3Standby.standby_reason).toBe("excluded");

    // 4. 发题后（open 阶段）试图更改名单应返回 409 冲突
    const lockedOpen = await adminPost(cookie, nonce, "roster_config", {
      mode: "all",
    });
    expect(lockedOpen.status).toBe(409);

    // 5. 被排除设备 D3 强行发送投票包（模拟断网缓存补传）应被拦截且不计票
    d3.sendJson({ v: 1, type: "vote", poll_id: d1Poll.poll.id, choice: 0 });
    const d3Err = await d3.nextJson<{ type: string; message: string }>();
    expect(d3Err.type).toBe("error");
    expect(d3Err.message).toContain("未安排此设备参与");
    const d3Reset = await d3.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d3Reset.poll).toBeNull();
    expect(d3Reset.standby_reason).toBe("excluded");

    // 6. 发题后中途新连入的 D4 在「选中参与」模式下自动旁观，强投同样被拒
    const d4 = await DeviceClient.connect();
    d4.sendJson({ v: 1, type: "hello", device_id: "aa0000000004", code: joinCode });
    const d4Snap = await d4.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d4Snap.poll).toBeNull();
    expect(d4Snap.standby_reason).toBe("excluded");
    d4.sendJson({ v: 1, type: "vote", poll_id: d1Poll.poll.id, choice: 1 });
    expect((await d4.nextJson<{ type: string }>()).type).toBe("error");
    await d4.nextJson();

    // 7. 原本离线但已被预选的 D2 此时重新上线，立刻拿到进行中的题目并成功投票
    const d2 = await DeviceClient.connect();
    d2.sendJson({ v: 1, type: "hello", device_id: "aa0000000002", code: joinCode });
    const d2Poll = await d2.nextJson<{ poll: { id: string; title: string } }>();
    expect(d2Poll.poll.id).toBe(d1Poll.poll.id);

    d1.sendJson({ v: 1, type: "vote", poll_id: d1Poll.poll.id, choice: 0 });
    await d1.nextJson();
    d2.sendJson({ v: 1, type: "vote", poll_id: d1Poll.poll.id, choice: 0 });
    await d2.nextJson();

    // 8. 收票中追加第 2 题应沿用冻结名单，仅推给 D1 和 D2
    const q2Id = "1234567890abcdef";
    const appendResp = await adminPost(cookie, nonce, "append_question", {
      batch_id: d1Poll.poll.id,
      question_id: q2Id,
      title: "追加第二题",
      options: ["甲", "乙"],
      mode: "single",
    });
    expect(appendResp.status).toBe(200);
    expect(await appendResp.json()).toEqual({ ok: true, pushed_to: 2 });
    expect((await d1.nextJson<{ poll: { id: string } }>()).poll.id).toBe(q2Id);
    expect((await d2.nextJson<{ poll: { id: string } }>()).poll.id).toBe(q2Id);
    expect((await d3.nextJson<{ poll: unknown }>()).poll).toBeNull();
    expect((await d4.nextJson<{ poll: unknown }>()).poll).toBeNull();

    // 检查只读大屏：聚合数字准确，但隐藏 device_ids 隐私
    const stageToken = new URL(stagePath, ORIGIN).searchParams.get("stage_token")!;
    const stageState = (await (
      await workerFetch(`/api/state?stage_token=${encodeURIComponent(stageToken)}`)
    ).json()) as {
      roster: { device_ids: string[] };
      active_roster: {
        mode: string;
        locked: boolean;
        device_ids: string[];
        eligible_total: number;
        eligible_online: number;
        excluded_count: number;
        summary: string;
      };
    };
    expect(stageState.roster.device_ids).toEqual([]);
    expect(stageState.active_roster).toMatchObject({
      mode: "selected",
      locked: true,
      device_ids: [],
      eligible_total: 2,
      eligible_online: 2,
      excluded_count: 2,
      summary: "仅选中 2 台参与",
    });

    // 9. 截止阶段（closed）依然锁定名单不可改
    expect((await adminPost(cookie, nonce, "close", { poll_id: d1Poll.poll.id })).status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    await d3.nextJson();
    await d4.nextJson();
    expect((await adminPost(cookie, nonce, "roster_config", { mode: "all" })).status).toBe(409);

    // 10. 公布结果后，允许旁观查看（excluded_see_results: true），D3 收到结果（my_choice: -1）并能切题查看
    expect((await adminPost(cookie, nonce, "publish", { poll_id: d1Poll.poll.id })).status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    const d3Pub = await d3.nextJson<{
      poll: { phase: string; my_choice: number; total: number; counts: number[] };
      standby_reason?: string;
    }>();
    expect(d3Pub.standby_reason).toBe("observer");
    expect(d3Pub.poll.phase).toBe("published");
    expect(d3Pub.poll.my_choice).toBe(-1);
    expect(d3Pub.poll.total).toBe(2);
    expect(d3Pub.poll.counts).toEqual([2, 0]);
    await d4.nextJson();

    d3.sendJson({ v: 1, type: "view", poll_id: q2Id });
    const d3ViewQ2 = await d3.nextJson<{ poll: { id: string; phase: string } }>();
    expect(d3ViewQ2.poll.id).toBe(q2Id);
    expect(d3ViewQ2.poll.phase).toBe("published");

    // 验证历史与 CSV 准确记录参与范围
    const csvText = await (await workerFetch(`/api/history/${d1Poll.poll.id}/csv`, { headers: { Cookie: cookie } })).text();
    expect(csvText).toContain("参与范围");
    expect(csvText).toContain("仅选中 2 台参与");

    // 11. 公布后名单解锁：切为「排除指定」，排除 D3，允许中途新机，且旁观不看结果（excluded_see_results: false）
    expect(
      (await adminPost(cookie, nonce, "roster_config", {
        mode: "exclude",
        device_ids: ["aa0000000003"],
        allow_late_join: true,
        excluded_see_results: false,
      })).status,
    ).toBe(200);

    const start2 = await adminPost(cookie, nonce, "create", {
      title: "排除单机第二轮",
      options: ["红", "蓝"],
    });
    expect(start2.status).toBe(200);
    // D1, D2, D4 共 3 台参与在线；D3 刚还在看上一轮结果，此刻必须被清回 poll: null
    expect(await start2.json()).toEqual({ ok: true, pushed_to: 3 });

    const d1R2 = await d1.nextJson<{ poll: { id: string; title: string } }>();
    await d2.nextJson();
    await d4.nextJson();
    const d3Cleared = await d3.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d3Cleared.poll).toBeNull();
    expect(d3Cleared.standby_reason).toBe("excluded");

    // 允许中途新机时，新连入的 D5 直接拿到本轮题目并可正常投票
    const d5 = await DeviceClient.connect();
    d5.sendJson({ v: 1, type: "hello", device_id: "aa0000000005", code: joinCode });
    const d5Poll = await d5.nextJson<{ poll: { id: string } }>();
    expect(d5Poll.poll.id).toBe(d1R2.poll.id);
    d5.sendJson({ v: 1, type: "vote", poll_id: d1R2.poll.id, choice: 1 });
    await d5.nextJson();

    // 公布第二轮结果：因 excluded_see_results: false，D3 依然保持 poll: null 且拒绝 view
    expect((await adminPost(cookie, nonce, "publish", { poll_id: d1R2.poll.id })).status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    await d4.nextJson();
    await d5.nextJson();
    const d3StillQuiet = await d3.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d3StillQuiet.poll).toBeNull();
    expect(d3StillQuiet.standby_reason).toBe("excluded");
    d3.sendJson({ v: 1, type: "view", poll_id: d1R2.poll.id });
    expect((await d3.nextJson<{ type: string; message: string }>()).message).toContain("未安排此设备查看结果");
    await d3.nextJson();

    // 12. 排除全部设备且关闭 allow_late_join 时拒绝发题；踢出设备时自动从 roster_devices 中清理僵尸 ID
    const allIds = ["aa0000000001", "aa0000000002", "aa0000000003", "aa0000000004", "aa0000000005"];
    expect(
      (await adminPost(cookie, nonce, "roster_config", {
        mode: "exclude",
        device_ids: allIds,
        allow_late_join: false,
      })).status,
    ).toBe(200);
    expect((await adminPost(cookie, nonce, "create", { title: "全排除锁定", options: ["1", "2"] })).status).toBe(400);

    // 踢出 D3 后，roster_devices 自动移除 D3
    expect((await adminPost(cookie, nonce, "kick", { device_id: "aa0000000003" })).status).toBe(200);
    const stateAfterKick = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      roster: { device_ids: string[] };
    };
    expect(stateAfterKick.roster.device_ids).not.toContain("aa0000000003");

    // 取消排除 D1 后在「排除指定 + 锁定名单」发第三轮：新机 D6 连入应被锁定在外
    expect(
      (await adminPost(cookie, nonce, "roster_config", {
        mode: "exclude",
        device_ids: ["aa0000000002", "aa0000000004", "aa0000000005"],
        allow_late_join: false,
      })).status,
    ).toBe(200);
    const start3 = await adminPost(cookie, nonce, "create", { title: "排除并锁定第三轮", options: ["是", "否"] });
    expect(start3.status).toBe(200);
    expect(await start3.json()).toEqual({ ok: true, pushed_to: 1 });

    const d6 = await DeviceClient.connect();
    d6.sendJson({ v: 1, type: "hello", device_id: "aa0000000006", code: joinCode });
    const d6Snap = await d6.nextJson<{ poll: unknown; standby_reason?: string }>();
    expect(d6Snap.poll).toBeNull();
    expect(d6Snap.standby_reason).toBe("excluded");

    d1.close();
    d2.close();
    d3.close();
    d4.close();
    d5.close();
    d6.close();
  });

  it("支持自定义可复用投票模式（增删改、4 类规则引擎、冻结快照防失真、题库复用与会场隔离）", async () => {
    const { cookie, nonce, joinCode } = await loginAdmin();

    // 1. 参数校验与边界防呆
    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "五分评分", // 与内置重名
        base_kind: "rating",
        fixed_options: ["低", "高"],
        weights: [1, 5],
      })).status,
    ).toBe(400);

    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "无效弃权",
        base_kind: "approval",
        fixed_options: ["赞成", "反对"],
        yes_index: 0,
        abstain_index: 1, // 仅 2 项时不可设弃权
        pass_op: "gt",
        pass_pct: 50,
      })).status,
    ).toBe(400);

    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "不可能通过",
        base_kind: "approval",
        fixed_options: ["赞成", "反对"],
        yes_index: 0,
        abstain_index: null,
        pass_op: "gt", // >100% 不可能成立
        pass_pct: 100,
      })).status,
    ).toBe(400);

    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "分值不匹配",
        base_kind: "rating",
        fixed_options: ["差", "中", "好"],
        weights: [1, 2],
      })).status,
    ).toBe(400);

    // 2. 创建 4 种不同类型的自定义模式
    const mApprovalRes = await adminPost(cookie, nonce, "custom_mode_save", {
      name: "2/3多数表决",
      guide: "达到 66.7% 通过",
      base_kind: "approval",
      fixed_options: ["同意", "反对", "弃权"],
      yes_index: 0,
      abstain_index: 2,
      pass_op: "gte",
      pass_pct: 66.7,
    });
    expect(mApprovalRes.status).toBe(200);
    const { mode_id: approvalModeId } = (await mApprovalRes.json()) as { mode_id: string };

    // 同会场重名应返回 409
    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "2/3多数表决",
        base_kind: "single",
        fixed_options: ["甲", "乙"],
      })).status,
    ).toBe(409);

    const { mode_id: ratingModeId } = (await (
      await adminPost(cookie, nonce, "custom_mode_save", {
        name: "四档满意度",
        base_kind: "rating",
        fixed_options: ["非常满意", "满意", "一般", "不满意"],
        weights: [10, 7, 4, 0],
        unit: "分",
      })
    ).json()) as { mode_id: string };

    const { mode_id: quizModeId } = (await (
      await adminPost(cookie, nonce, "custom_mode_save", {
        name: "是非判断",
        base_kind: "quiz",
        fixed_options: ["正确", "错误"],
      })
    ).json()) as { mode_id: string };

    const { mode_id: singleModeId } = (await (
      await adminPost(cookie, nonce, "custom_mode_save", {
        name: "红蓝对决",
        base_kind: "single",
        fixed_options: ["红队", "蓝队"],
      })
    ).json()) as { mode_id: string };

    // 验证编辑模式（不冲突自身名称，且生效）
    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        id: singleModeId,
        name: "红蓝对决",
        guide: "两队二选一",
        base_kind: "single",
        fixed_options: ["红方", "蓝方"],
      })).status,
    ).toBe(200);

    // 3. 保存一道引用自定义模式的题库题目，供稍后删除模式后验证快照复用
    const libQuestionId = "aaaa1111bbbb2222";
    expect(
      (await adminPost(cookie, nonce, "library_save", {
        id: libQuestionId,
        revision: null,
        title: "年度提案是否通过",
        custom_mode_id: approvalModeId,
      })).status,
    ).toBe(200);

    // 4. 3 台设备接入并批量发起 4 道自定义模式投票
    const d1 = await DeviceClient.connect();
    const d2 = await DeviceClient.connect();
    const d3 = await DeviceClient.connect();
    d1.sendJson({ v: 1, type: "hello", device_id: "cc0000000001", code: joinCode });
    d2.sendJson({ v: 1, type: "hello", device_id: "cc0000000002", code: joinCode });
    d3.sendJson({ v: 1, type: "hello", device_id: "cc0000000003", code: joinCode });
    await d1.nextJson();
    await d2.nextJson();
    await d3.nextJson();

    const batchRes = await adminPost(cookie, nonce, "create_batch", {
      questions: [
        { title: "章程修订案", custom_mode_id: approvalModeId },
        { title: "本次活动体验", custom_mode_id: ratingModeId },
        { title: "太阳从东边升起", custom_mode_id: quizModeId, correct_choice: 0 },
        { title: "支持哪一队", custom_mode_id: singleModeId },
      ],
    });
    expect(batchRes.status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    await d3.nextJson();

    const liveState = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      supports_custom_modes: boolean;
      custom_modes: Array<{ id: string; name: string }>;
      batch: { id: string; polls: Array<{ id: string; options: string[]; mode_meta?: { name: string } }> };
    };
    expect(liveState.supports_custom_modes).toBe(true);
    expect(liveState.custom_modes.length).toBe(4);
    const [q1, q2, q3, q4] = liveState.batch.polls;
    expect(q1.options).toEqual(["同意", "反对", "弃权"]);
    expect(q4.options).toEqual(["红方", "蓝方"]);

    // 3 台设备分别投票：
    // q1（2/3 多数表决，>=66.7%）：2 票同意 + 0 反对 + 1 弃权 => 有效票 2 票全赞成 100% 通过！
    d1.sendJson({ v: 1, type: "vote", poll_id: q1.id, choice: 0 });
    await d1.nextJson();
    d2.sendJson({ v: 1, type: "vote", poll_id: q1.id, choice: 0 });
    await d2.nextJson();
    d3.sendJson({ v: 1, type: "vote", poll_id: q1.id, choice: 2 });
    await d3.nextJson();

    // q2（四档满意度，10/7/4/0）：10 + 7 + 4 = 21 分，平均 7.00 分
    d1.sendJson({ v: 1, type: "vote", poll_id: q2.id, choice: 0 });
    await d1.nextJson();
    d2.sendJson({ v: 1, type: "vote", poll_id: q2.id, choice: 1 });
    await d2.nextJson();
    d3.sendJson({ v: 1, type: "vote", poll_id: q2.id, choice: 2 });
    await d3.nextJson();

    // q3（是非判断，正确=0）：2 对 1 错
    d1.sendJson({ v: 1, type: "vote", poll_id: q3.id, choice: 0 });
    await d1.nextJson();
    d2.sendJson({ v: 1, type: "vote", poll_id: q3.id, choice: 0 });
    await d2.nextJson();
    d3.sendJson({ v: 1, type: "vote", poll_id: q3.id, choice: 1 });
    await d3.nextJson();

    // q4（红蓝对决）
    d1.sendJson({ v: 1, type: "vote", poll_id: q4.id, choice: 0 });
    await d1.nextJson();

    // 公布结果并检查 4 种自定义模式的实时统计
    expect((await adminPost(cookie, nonce, "publish", { poll_id: q1.id })).status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    await d3.nextJson();

    const afterPub = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      batch: {
        polls: Array<{
          mode: string;
          mode_meta?: { name: string };
          mode_summary: Record<string, unknown>;
        }>;
      };
    };
    expect(afterPub.batch.polls[0].mode_meta?.name).toBe("2/3多数表决");
    expect(afterPub.batch.polls[0].mode_summary).toMatchObject({
      yes: 2,
      no: 0,
      abstain: 1,
      approval_pct: 100,
      passed: true,
      pass_pct: 66.7,
      pass_op: "gte",
    });
    expect(afterPub.batch.polls[1].mode_meta?.name).toBe("四档满意度");
    expect(afterPub.batch.polls[1].mode_summary).toMatchObject({
      average: 7,
      total_score: 21,
      unit: "分",
    });
    expect(afterPub.batch.polls[2].mode_meta?.name).toBe("是非判断");
    expect(afterPub.batch.polls[2].mode_summary).toMatchObject({ correct_count: 2 });

    // 5. 删除所有自定义模式后，历史统计、CSV 与题库旧题快照依然 100% 完整可用！
    expect((await adminPost(cookie, nonce, "custom_mode_delete", { id: approvalModeId })).status).toBe(200);
    expect((await adminPost(cookie, nonce, "custom_mode_delete", { id: ratingModeId })).status).toBe(200);

    const csvText = await (
      await workerFetch(`/api/history/${q1.id}/csv`, { headers: { Cookie: cookie } })
    ).text();
    expect(csvText).toContain("2/3多数表决");
    expect(csvText).toContain("阈值 ≥66.7%");
    expect(csvText).toContain("四档满意度");
    expect(csvText).toContain("平均 7.00 分 · 总计 21 分");

    // 读取题库中的旧题并凭借其冻结 mode_meta 快照再次成功发起投票（测试 2 票赞成 1 票反对 = 66.67% < 66.7% 判定为未通过！）
    const libResp = (await (
      await workerFetch("/api/question_library", { headers: { Cookie: cookie } })
    ).json()) as {
      questions: Array<{
        id: string;
        title: string;
        options: string[];
        mode: string;
        mode_meta?: Record<string, unknown>;
      }>;
    };
    const savedLibQ = libResp.questions.find((q) => q.id === libQuestionId)!;
    expect(savedLibQ.mode_meta).toMatchObject({ name: "2/3多数表决", pass_pct: 66.7, pass_op: "gte" });

    const reuseRes = await adminPost(cookie, nonce, "create", {
      title: savedLibQ.title,
      options: savedLibQ.options,
      mode: savedLibQ.mode,
      mode_meta: savedLibQ.mode_meta,
    });
    expect(reuseRes.status).toBe(200);
    const snapR2 = await d1.nextJson<{ poll: { id: string } }>();
    await d2.nextJson();
    await d3.nextJson();

    // 2 票同意 + 1 票反对 = 66.6667% < 66.7%，必须严格判为未通过
    d1.sendJson({ v: 1, type: "vote", poll_id: snapR2.poll.id, choice: 0 });
    await d1.nextJson();
    d2.sendJson({ v: 1, type: "vote", poll_id: snapR2.poll.id, choice: 0 });
    await d2.nextJson();
    d3.sendJson({ v: 1, type: "vote", poll_id: snapR2.poll.id, choice: 1 });
    await d3.nextJson();

    const r2State = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      poll: { mode_summary: { passed: boolean; approval_pct: number } };
    };
    expect(r2State.poll.mode_summary.passed).toBe(false);
    expect(r2State.poll.mode_summary.approval_pct).toBeCloseTo(66.67, 1);

    // 6. 验证最多支持 10 个投票选项（常规单选 & 自定义评分均支持 10 项，11 项被 400 拒绝）
    expect((await adminPost(cookie, nonce, "publish", { poll_id: snapR2.poll.id })).status).toBe(200);
    await d1.nextJson();
    await d2.nextJson();
    await d3.nextJson();

    const elevenOpts = Array.from({ length: 11 }, (_, i) => `选项${i + 1}`);
    expect(
      (await adminPost(cookie, nonce, "create", { title: "超出10项", options: elevenOpts })).status,
    ).toBe(400);
    expect(
      (await adminPost(cookie, nonce, "custom_mode_save", {
        name: "超10项模式",
        base_kind: "single",
        fixed_options: elevenOpts,
      })).status,
    ).toBe(400);

    const tenOpts = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
    const { mode_id: tenRatingId } = (await (
      await adminPost(cookie, nonce, "custom_mode_save", {
        name: "十档打分",
        base_kind: "rating",
        fixed_options: tenOpts,
        weights: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        unit: "分",
      })
    ).json()) as { mode_id: string };

    const tenRes = await adminPost(cookie, nonce, "create", {
      title: "十项评选",
      custom_mode_id: tenRatingId,
    });
    expect(tenRes.status).toBe(200);
    const snapTen = await d1.nextJson<{ poll: { id: string; options: string[] } }>();
    expect(snapTen.poll.options).toHaveLength(10);
    await d2.nextJson();
    await d3.nextJson();

    // 选择第 10 项（下标 9）应成功计票并汇总为 10 分
    d1.sendJson({ v: 1, type: "vote", poll_id: snapTen.poll.id, choice: 9 });
    await d1.nextJson();
    const tenState = (await (await workerFetch("/api/state", { headers: { Cookie: cookie } })).json()) as {
      poll: { counts: number[]; total: number; mode_summary: { average: number; total_score: number } };
    };
    expect(tenState.poll.total).toBe(1);
    expect(tenState.poll.counts[9]).toBe(1);
    expect(tenState.poll.mode_summary).toMatchObject({ average: 10, total_score: 10 });

    d1.close();
    d2.close();
    d3.close();
  });
});
