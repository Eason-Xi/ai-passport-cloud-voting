# 共选云投 · Cloudflare 云端主持台

基于 **Cloudflare Workers + Durable Objects（SQLite + WebSocket Hibernation + Alarms）** 与 Static Assets 的云端主持服务端，手机浏览器直接控场，无需任何电脑客户端。

## 部署步骤

```bash
cd cloudflare
npm install
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
```

- 默认发布到免费 `https://gongxuan-cloud-voting.<你的子域>.workers.dev`；
- 如需绑定自定义域名（国内网络直连更稳），复制 `wrangler.jsonc` 为本机忽略的 `wrangler.local.jsonc`，取消 `routes` 注释填入你的域名后执行 `npm run deploy:custom`。

## 开启多用户邮箱验证码登录（独立会场）

默认仅配置 `ADMIN_PASSWORD` 时为单会场密码模式。配置发件邮箱 `EMAIL_FROM` 与任一发信后端后，自动开启**多用户邮箱无密登录**（每位用户登录即获得独立会场、独立 4 位入场码、独立题库/历史/设备与只读大屏）：

1. **Cloudflare 原生 Email Sending（需在 Cloudflare 开通域名发信）**：
   - 在 `wrangler.local.jsonc` 中启用 `send_email` Binding（`name: "EMAIL"`）并在 `vars` 中设置 `EMAIL_FROM`（如 `noreply@example.com`）。
   - 注：Cloudflare Workers Free 套餐仅支持向已验证收件邮箱发信；向任意外部邮箱发信需升级 Workers Paid。
2. **Resend HTTP API（零依赖、免费层支持任意外部邮箱）**：
   - 在 `wrangler.local.jsonc` 的 `vars` 中设置 `EMAIL_FROM`，并执行 `npx wrangler secret put RESEND_API_KEY` 即可。
3. **可选白名单**：如需仅限特定成员使用，可通过 `ALLOWED_EMAILS`（如 `alice@example.com,@company.com`）限定允许登录的邮箱。

## 本地开发与测试

```bash
cp .dev.vars.example .dev.vars
npm run dev            # 启动本地开发服务 http://127.0.0.1:8787
npm run typecheck      # TypeScript 类型检查
npm test               # 在真实 workerd 运行时运行 Vitest 集成测试
npm run deploy:dry-run # 构建检查（不上传线上）
```
