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

## 本地开发与测试

```bash
cp .dev.vars.example .dev.vars
npm run dev            # 启动本地开发服务 http://127.0.0.1:8787
npm run typecheck      # TypeScript 类型检查
npm test               # 在真实 workerd 运行时运行 Vitest 集成测试
npm run deploy:dry-run # 构建检查（不上传线上）
```
