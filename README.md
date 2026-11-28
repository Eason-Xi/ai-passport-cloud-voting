**English** · [简体中文](README.zh_CN.md)

# Gongxuan Cloud Voting · Anywhere Online Hardware Voting System

**Gongxuan Cloud Voting (AI Passport Cloud Voting)** is a zero-desktop-client, cloud-hosted real-time hardware voting system that works anywhere with internet access.

Hosts control everything straight from **any phone or tablet browser**, while participants answer on **FoloToy AI Passport** hardware voters (ESP32-C3, 8 MB flash, three physical buttons) connected to any 2.4 GHz Wi-Fi or mobile hotspot.

- **Zero Desktop Client & Multi-User Isolated Rooms**: powered by Cloudflare Workers + SQLite Durable Objects + WebSocket Hibernation + Alarms. Supports passwordless **6-digit email OTP sign-in** (each user gets an isolated room with its own join code, devices, library, history, and read-only stage link — with zero voter firmware changes) as well as single-room `ADMIN_PASSWORD` fallback. Lock your phone or switch apps anytime without interrupting live voting or countdown deadlines.
- **Vote Anywhere Online**: voters connect over encrypted `wss://` (port 443), bypassing hotel/corporate Wi-Fi client isolation and enabling remote or multi-venue sessions.
- **Flexible Capacity & Room Control**: 10 voters by default, configurable online from **1 to 200 devices**, with custom or randomized **4-digit join codes**, seat labels, and one-tap **kick online device** (preventing auto-rejoin with the old code).
- **Full Voting Toolkit**: single or batch polls (up to **50 questions**), **live question appending**, **4 voting modes** (Single Choice, Approval, 5-Point Rating, Quiz), **countdown deadlines**, and **first-vote locking**.
- **Read-Only Stage & Exports**: share a login-free read-only projection link with host controls hidden; archive every session with question library reuse, UTF-8 BOM **CSV**, and high-res **PNG** export.

> Looking for the completely offline LAN desktop version? See the companion repository [ai-passport-lan-voting](https://github.com/Eason-Xi/ai-passport-lan-voting). Board support derives from [AI Passport](https://github.com/Eason-Xi/ai-passport) (MIT).

---

## Quick Start

### 1. Deploy the Cloud Host Console to Cloudflare

```bash
cd cloudflare
npm install
npx wrangler login
npm run deploy
npx wrangler secret put ADMIN_PASSWORD
```

- **Zero Custom Domain Needed**: works immediately on `https://gongxuan-cloud-voting.<subdomain>.workers.dev`.
- **Optional Custom Domain**: copy [cloudflare/wrangler.jsonc](cloudflare/wrangler.jsonc) to the git-ignored `cloudflare/wrangler.local.jsonc`, uncomment `routes` with your own Cloudflare-managed subdomain (e.g., `vote.example.com`), and run `npm run deploy:custom`. Cloudflare provisions an Edge TLS certificate trusted natively by the voter firmware.

### 2. Flash the Cloud Firmware to AI Passport (ESP32-C3)

Download verified firmware binaries from [GitHub Releases](https://github.com/Eason-Xi/ai-passport-cloud-voting/releases/latest) (or build from source with ESP-IDF 5.5.3 via `./tools/validate.sh`). Replace `PORT` with your serial device (e.g., `/dev/cu.usbmodem101` or `COM5`):

| Purpose | File | Command |
| --- | --- | --- |
| Full install / clean flash | `FoloToy-AI-Passport-full.bin` | `python -m esptool --chip esp32c3 -p PORT -b 460800 write_flash 0x0 FoloToy-AI-Passport-full.bin` |
| App-only update (keeps NVS) | `FoloToy-AI-Passport.bin` | `python -m esptool --chip esp32c3 -p PORT -b 460800 write_flash 0x10000 FoloToy-AI-Passport.bin` |

### 3. Host on Your Phone & Enroll Voters

1. Open your deployed HTTPS URL on your phone, sign in with your email OTP or `ADMIN_PASSWORD`, and note the **4-digit join code**.
2. Scan the QR code on each AI Passport to join its `Vote-xxxxxx` hotspot (`http://192.168.4.1/`), choose any internet-capable **2.4 GHz Wi-Fi** (or mobile hotspot), enter your **cloud host domain** (e.g., `vote.example.com`) and the **4-digit join code**, then submit.
3. Need to rotate the join code or join another host's room? Participants simply hold **OK** on their voter and enter the new 4-digit code directly with the three buttons without re-provisioning Wi-Fi.
4. For projection, tap **Copy read-only stage link** in the Devices panel and open it on any venue laptop or tablet browser.

---

## Development & Verification

```bash
# Cloudflare Workers typecheck, real workerd Vitest suite, and dry-run bundle
cd cloudflare
npm run typecheck
npm test
npm run deploy:dry-run

# Full repository gate (requires ESP-IDF 5.5.3)
./tools/validate.sh
```

## License

See [LICENSE](LICENSE). Chinese font assets (6,994 characters, 18 px Source Han Sans SC) and license live under [assets/fonts/](assets/fonts/).
