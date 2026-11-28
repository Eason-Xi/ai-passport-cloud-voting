// Secrets 与可选邮箱发信配置通过 `wrangler secret put`、`.dev.vars` 或本机 `wrangler.local.jsonc` 注入
interface Env {
  ADMIN_PASSWORD?: string;
  ALLOW_UNAUTHENTICATED_LOCAL?: string;
  EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
  RESEND_API_KEY?: string;
  ALLOWED_EMAILS?: string;
}

declare namespace Cloudflare {
  interface Env {
    ADMIN_PASSWORD?: string;
    ALLOW_UNAUTHENTICATED_LOCAL?: string;
    EMAIL?: SendEmail;
    EMAIL_FROM?: string;
    EMAIL_FROM_NAME?: string;
    RESEND_API_KEY?: string;
    ALLOWED_EMAILS?: string;
  }
}
