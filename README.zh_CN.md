**简体中文** · [English](README.md)

# 共选云投 · 随时随地有网即投的硬件多人投票系统

**共选云投（AI Passport Cloud Voting）**是一套无需电脑客户端、随时随地有网就能发起和参与的软硬件结合多人实时投票系统。

主持人只需打开**手机或任意浏览器**即可控场；参与者手持 **FoloToy AI Passport（ESP32-C3、8 MB Flash、三枚实体按键）**，连接任意可上网的 2.4 GHz Wi-Fi 或手机热点即可实时参与，彻底摆脱电脑客户端和局域网隔离限制。

- **零电脑客户端与多用户独立会场**：基于 Cloudflare Workers + Durable Objects（SQLite + WebSocket Hibernation + Alarms），iPhone / Android 手机浏览器打开即用；支持**邮箱 6 位验证码登录**（每人自动拥有完全隔离的独立会场、独立 4 位入场码、题库、历史与只读大屏），亦兼容单会场管理员密码模式，手机锁屏、切微信也不影响收票与定时截止；
- **随时随地有网即投**：硬件投票器通过加密 `wss://`（443 端口）接入，不挑网络环境，无惧酒店/企业 Wi-Fi 客户端隔离，跨城市远程同步投票同样可行；
- **弹性规模与会场掌控**：默认 10 台，设备上限可在线调至 **1～200 台**，支持自定义或随机更换 **4 位入场码**、为设备备注席位名，以及随时将在线设备**踢出会场**（防原码自动重连回流）；
- **丰富题型与控场**：单题或最多 **50 题批量发起**、收票中**临时加题**、**4 种投票模式**（普通单选 / 赞成·反对·弃权 / 五分评分 / 答题测验）、**定时倒计时截止**与**首票确认锁定**；
- **只读大屏与数据留存**：一键复制**免登录只读大屏链接**防误触投屏；内置云端题库、历史归档回看、带 UTF-8 BOM 的 **CSV 表格**与高清 **PNG 结果图**导出。

> 如需完全无外网的纯局域网电脑版，请查看姐妹仓库 [ai-passport-lan-voting](https://github.com/Eason-Xi/ai-passport-lan-voting)。硬件板级驱动沿用 [AI Passport](https://github.com/Eason-Xi/ai-passport)（MIT 许可证）。

---

## 快速上手（5 分钟跑通全流程）

### 1. 一键部署你的云端主持台（Cloudflare）

后端位于 [cloudflare/](cloudflare/)，免服务器运维，免费额度即可轻松支撑常规活动：

```bash
cd cloudflare
npm install
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
```

- **开箱免域名**：部署完成后直接获得 `https://gongxuan-cloud-voting.<你的子域>.workers.dev` 即可使用。
- **绑定自定义域名（国内网络推荐）**：部分国内网络直连 `*.workers.dev` 可能不稳定。如果你在 Cloudflare 托管了自己的域名，将 [cloudflare/wrangler.jsonc](cloudflare/wrangler.jsonc) 复制为本机忽略的 `cloudflare/wrangler.local.jsonc`，取消 `routes` 注释填入你的域名（例如 `vote.example.com`），再运行：
  ```bash
  npm run deploy:custom
  ```
  Cloudflare 会自动签发免费 HTTPS 证书，投票器内置根证书包原生信任。

### 2. 给 AI Passport 刷写云端投票固件

从 [GitHub Releases](https://github.com/Eason-Xi/ai-passport-cloud-voting/releases/latest) 下载固件（或在激活 **ESP-IDF 5.5.3** 后运行 `./tools/validate.sh` 自行编译）。将 `PORT` 替换为实际 USB 串口（例如 macOS `/dev/cu.usbmodem101`、Windows `COM5`）：

| 用途 | 固件文件 | 刷写命令 |
| --- | --- | --- |
| 首次刷写 / 全量刷新 | `FoloToy-AI-Passport-full.bin` | `python -m esptool --chip esp32c3 -p PORT -b 460800 write_flash 0x0 FoloToy-AI-Passport-full.bin` |
| 更新已有同分区设备（保留配网） | `FoloToy-AI-Passport.bin` | `python -m esptool --chip esp32c3 -p PORT -b 460800 write_flash 0x10000 FoloToy-AI-Passport.bin` |

校验下载完整性请对照 Release 附带的 `SHA256SUMS.txt`。

### 3. 手机控场与投票器联网入场

1. **手机打开云端主持台**：浏览器访问你部署好的 HTTPS 地址，使用邮箱验证码或 `ADMIN_PASSWORD` 登录（会话默认保持 30 天，窄屏手机底部提供「出题 / 计票 / 设备 / 历史」快捷导航），记下顶部 **4 位入场码**。
2. **投票器扫码联网**：
   - 打开投票器开关（若此前已配网，长按确认键 → 选择「重新配置网络」），手机扫屏幕二维码加入 `Vote-xxxxxx` 热点，打开配网页（未自动弹出时扫第二个码或访问 `http://192.168.4.1/`）。
   - 选择任意可上网的 **2.4 GHz Wi-Fi**（或另一部手机开启的 2.4 GHz 热点）并输入密码。
   - 填入你的**云端主持台地址**（例如 `vote.example.com`，会自动补全为 `wss://vote.example.com/ws`）与 **4 位入场码**，点击「**连接并入场**」。
   - 验证成功后投票器自动保存配置并重启连入云端。后续更换场地 Wi-Fi 时，配网页会自动回填上次的云端地址；若仅在主持台点了「换码」或切换他人会场，参与者只需在投票器上**长按确认键 → 输入新 4 位入场码**即可免手机三键直连新会场。
3. **现场大屏投屏（只读防误触）**：在手机主持台「参与设备」点击「**复制大屏只读链接**」，发给现场投影电脑或平板浏览器即可免登录全屏投屏（自动隐藏控场按钮）。

---

## 核心功能一览

### 四种投票模式

| 模式 | 选项设置 | 计票与展示 |
| --- | --- | --- |
| **普通单选** | 自定义 2～6 项 | 统计各选项票数与比例，高亮领先项（支持并列最高）。 |
| **赞成 / 反对 / 弃权** | 自动填充 3 项 | 赞成票严格超过 `赞成 + 反对` 的一半即通过，弃权单独计入参与与总票数。 |
| **五分评分** | 自动填充 1～5 分 | 实时计算精确至两位小数的平均分及各分数段票数。 |
| **答题测验** | 自定义 2～6 项并指定正解 | 公布后高亮正确答案，汇总答对人数与正确率。 |

### 参与者实体三键操作

- **选票与锁票**：短按 **上 / 下键** 移动光标，短按 **确认键** 查看确认页，再按 **确认键** 提交锁票（确认页按方向键返回重选；提交前写入 NVS，断电重启自动幂等补交）。
- **多题翻看**：批量发起 2～50 题后，提交一题自动跳转下一道未答题；公布结果后短按确认键或长按上下键翻题，主持人也可一键将某题结果同步展示给全场。
- **快捷菜单**：任意正常页面**长按确认键**可本机输入新 4 位入场码直连当前云端地址，或进入重新配网。

### 安全性与数据留存

- **公网防护**：管理员密码通过 Cloudflare Secret 托管并采用 Web Crypto 常量时间比对 + 登录失败限流；所有写接口强制校验 `HttpOnly` 会话 Cookie、`X-Host-Nonce` 与同源 `Origin`；支持随时一键「换码」防止旧场设备蹭连。
- **历史与导出**：每场截止或公布自动在 SQLite 事务中归档至「投票历史」，支持回看、一键复用题目、导出带 UTF-8 BOM 的 **CSV**（自动防表格公式注入）与高清 **PNG 结果图**。

---

## 本地开发与验证

```bash
# 1. Cloudflare 后端本地调试与测试（真实 workerd 运行时）
cd cloudflare
cp .dev.vars.example .dev.vars
npm run dev          # 本地启动 http://127.0.0.1:8787
npm run typecheck    # TypeScript 类型检查
npm test             # 运行 Durable Objects / WebSocket / Alarm 全套测试
npm run deploy:dry-run

# 2. 全量主仓库验证（需激活 ESP-IDF 5.5.3）
# 包含：6,994 中文字库校验、镜像/归档单测、C 协议/模型 ASan+UBSan 测试、Cloudflare 测试与 ESP32-C3 固件编译
./tools/validate.sh
```

---

## 常见问题

| 现象 | 排查与解决 |
| --- | --- |
| 扫码连上热点后没弹出配网页 | 保持连接 `Vote-xxxxxx` 热点，按投票器上下键扫第二个二维码，或在手机浏览器直接访问 `http://192.168.4.1/`。 |
| Wi-Fi 列表搜不到网络 | ESP32-C3 仅支持 **2.4 GHz Wi-Fi**（iPhone 开热点请开启「最大兼容性」）；隐藏网络可选「手动输入网络名」。 |
| 填 `*.workers.dev` 连不上 | 部分国内网络对 `*.workers.dev` 存在限制，建议在 Cloudflare 绑定你自己的子域名（见上方 `wrangler.local.jsonc` 说明）。 |
| 发题提示「字库暂不支持」 | 设备与云端共享 **6,994 个常用简体汉字、英文与标点**（18 px 思源黑体 SC），按页面标红替换 Emoji 或冷僻字即可。 |
| 忘记云端管理员密码 | 在 `cloudflare/` 目录重新执行 `npx wrangler secret put ADMIN_PASSWORD` 覆盖即可，历史数据与题库保留不变。 |

## 许可证

详见 [LICENSE](LICENSE)。中文字体资源与许可证位于 [assets/fonts/](assets/fonts/)。
