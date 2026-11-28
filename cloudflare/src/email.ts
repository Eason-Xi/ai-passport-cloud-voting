import { escapeHtml } from "./validation.js";

export type EmailProvider = "resend" | "cloudflare" | null;

export class EmailDeliveryError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "EmailDeliveryError";
    this.status = status;
  }
}

export function getEmailProvider(env: Env): EmailProvider {
  const from = env.EMAIL_FROM?.trim();
  if (!from) return null;
  if (env.RESEND_API_KEY?.trim()) return "resend";
  if (env.EMAIL && typeof env.EMAIL.send === "function") return "cloudflare";
  return null;
}

export function isEmailAuthEnabled(env: Env): boolean {
  return getEmailProvider(env) !== null;
}

function buildOtpEmailContent(code: string, hostLabel: string): {
  subject: string;
  text: string;
  html: string;
} {
  const safeHost = escapeHtml(hostLabel);
  const safeCode = escapeHtml(code);
  const subject = `【共选云投】登录验证码：${code}`;
  const text = [
    `共选云投 · 主持台登录验证码`,
    ``,
    `你的 6 位登录验证码为：${code}`,
    `有效期 5 分钟，仅限单次使用，请勿转发给他人。`,
    ``,
    `登录站点：${hostLabel}`,
    `如果这不是你本人发起的操作，请直接忽略此邮件。`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px 16px;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Microsoft YaHei',sans-serif;color:#1d1d1f;">
  <div style="max-width:460px;margin:0 auto;background:#ffffff;border-radius:18px;padding:28px 26px;box-shadow:0 6px 24px rgba(0,0,0,0.06);">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:20px;">
      <span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:8px;background:#1d1d1f;color:#ffffff;font-size:15px;font-weight:600;">共</span>
      <span style="font-size:16px;font-weight:600;color:#1d1d1f;">共选云投 · 主持台登录</span>
    </div>
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#424245;">
      你正在登录 <strong>${safeHost}</strong>，请在页面中输入以下 6 位一次性验证码，登录后即可拥有你的独立投票会场：
    </p>
    <div style="margin:18px 0;padding:18px 16px;border-radius:14px;background:#f5f5f7;text-align:center;">
      <span style="font-family:'SF Mono',ui-monospace,Menlo,Consolas,monospace;font-size:34px;font-weight:700;letter-spacing:0.24em;color:#1d1d1f;">${safeCode}</span>
    </div>
    <p style="margin:0 0 8px;font-size:12.5px;line-height:1.6;color:#6e6e73;">
      验证码 <strong>5 分钟</strong>内有效且仅可使用一次，请勿泄露给他人。
    </p>
    <p style="margin:0;font-size:12px;line-height:1.6;color:#86868b;">
      如非本人操作，请忽略此邮件。
    </p>
  </div>
</body>
</html>`;

  return { subject, text, html };
}

function classifyProviderError(rawMessage: string): EmailDeliveryError {
  const lower = rawMessage.toLowerCase();
  if (
    lower.includes("e_recipient_plan_restricted") ||
    lower.includes("verified_only") ||
    lower.includes("verified destination") ||
    lower.includes("not verified")
  ) {
    return new EmailDeliveryError(
      "当前免费版发信服务仅支持已验证邮箱，请联系站点管理员开通全量发信或验证该邮箱",
      403,
    );
  }
  if (lower.includes("rate") || lower.includes("quota") || lower.includes("429")) {
    return new EmailDeliveryError("发信服务暂时繁忙，请稍后再试", 429);
  }
  return new EmailDeliveryError("验证码邮件发送失败，请稍后重试", 502);
}

export async function sendOtpEmail(
  env: Env,
  toEmail: string,
  code: string,
  hostLabel: string,
): Promise<{ provider: Exclude<EmailProvider, null>; messageId?: string }> {
  const provider = getEmailProvider(env);
  const fromEmail = env.EMAIL_FROM?.trim();
  const fromName = env.EMAIL_FROM_NAME?.trim() || "共选云投";
  if (!provider || !fromEmail) {
    throw new EmailDeliveryError("服务端尚未配置邮箱发信服务", 503);
  }

  const { subject, text, html } = buildOtpEmailContent(code, hostLabel);

  if (provider === "resend") {
    const apiKey = env.RESEND_API_KEY!.trim();
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `${fromName} <${fromEmail}>`,
        to: [toEmail],
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error(
        JSON.stringify({
          message: "resend email delivery failed",
          status: response.status,
          detail: detail.slice(0, 300),
        }),
      );
      throw classifyProviderError(`${response.status} ${detail}`);
    }

    const payload = (await response.json().catch(() => ({}))) as { id?: string };
    return { provider: "resend", messageId: payload.id };
  }

  try {
    const result = await env.EMAIL!.send({
      from: { name: fromName, email: fromEmail },
      to: toEmail,
      subject,
      text,
      html,
    });
    return { provider: "cloudflare", messageId: result?.messageId };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: "cloudflare email delivery failed",
        error: raw.slice(0, 300),
      }),
    );
    throw classifyProviderError(raw);
  }
}
