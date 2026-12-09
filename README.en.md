<div align="center">

<p>
  <img src="icon.png" width="72" height="72" alt="Meoo" />
</p>

# opencode-meoo-auth

<p>
  <a href="README.md">简体中文</a> · <a href="README.en.md"><b>English</b></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Status-On--Demand%20%7C%20%E6%8C%89%E9%9C%80%E7%BB%B4%E6%8A%A4-d29922?style=flat-square" alt="Status: On-Demand" />
  <img src="https://img.shields.io/badge/Version-v1.6.0-1f6feb?style=flat-square" alt="Version v1.6.0" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/License-MIT-6e7681?style=flat-square" alt="License MIT" />
</p>

<p><b>OpenCode &amp; Magpie provider plugin for Meoo 秒悟 (<code>meoo.com</code>)</b><br/>
Browser PKCE OAuth sign-in, read-only local state reuse, project service AK, live model catalog, points balance card, and optional web-cookie daily check-in.</p>

</div>

> [!NOTE]
> **Maintenance Status: On-Demand** — This plugin is feature-complete and maintained on demand (bug fixes and community PRs). For flagship active projects, visit the [Fish-under-sea profile](https://github.com/Fish-under-sea).

---

## ✨ Overview & Architecture

Published as `@fish-under-sea/opencode-meoo-auth`. In Magpie, it displays the short name **`Meoo`** on provider/plugin cards while showing the full package spec in plugin details.

Rather than running a custom streaming proxy, the plugin prepares credentials and the live model catalog, then delegates requests directly to the host's `@ai-sdk/openai-compatible` SDK:

```text
opencode-meoo-auth
  ├─ OAuth (PKCE) sign-in             → access/refresh tokens stored in host auth store
  ├─ Web Cookie binding (optional)    → webCookie stored independently for daily check-in
  ├─ /open/v1/cli-compat/...          → identity, projects, and project service AK
  ├─ GET {gateway}/models             → live model catalog (10-minute cache)
  └─ loader                           → hands baseURL + apiKey (project AK) to host SDK
                                          ↓
                        Magpie Model Picker / OpenCode Provider List
```

---

## 🚀 Quick Install

### Magpie

Add the package spec to `plugins.json` inside your Magpie data directory (or point `spec` to a local unpacked folder):

```json
{
  "plugins": [
    { "spec": "@fish-under-sea/opencode-meoo-auth@latest" }
  ]
}
```

Restart Magpie, select **Meoo** in the provider/plugin list, and sign in.

### OpenCode

Add the plugin to `opencode.json`:

```json
{
  "plugin": ["@fish-under-sea/opencode-meoo-auth@latest"]
}
```

```bash
opencode auth login   # Select Meoo
```

---

## 🔑 Sign-in Methods

| Method | Best For | Manual Steps |
| :--- | :--- | :--- |
| **Browser OAuth (PKCE)** | Most users (recommended) | Click Authorize once in browser; identity, project, and service AK are resolved automatically |
| **Reuse Local Session** | Existing `dsh-meoo-connect` / `meoo-proxy` users | None — strictly read-only lookup of `$DSH_HOME/meoo/state.json` or `~/.meoo-proxy/config.json` |
| **Bind Web Cookie (Daily Check-in)** | Users enabling daily login rewards | Copy full `Cookie:` header from `meoo.com` in DevTools → Network; only appends `webCookie`, preserving existing credentials |
| **Manual Project Service AK** | Pinning a specific project without OAuth | Copy `meoo_project_service_v1.*` from `meoo.com` Project → Cloud Services |

### Key Safeguards
- **Single-flight token refresh & rotation**: Automatically refreshes 5 minutes before expiry; declares `rotating: true` since Meoo refresh tokens are single-use, and marks `signIn: "expired"` on `invalid_grant`.
- **1 MiB request-body guard**: Automatically trims historical images, oversized tool outputs, and oldest messages before hitting the gateway's 1 MiB limit, with one additional retry on HTTP 413.
- **Zero credential files on disk**: All tokens, AKs, and cookies live solely in the host auth store (`plugin-auth.json` / `auth.json`).

---

## 📊 Models, Reasoning Effort & Daily Check-in

### Supported Model Specs

| Model | Model ID | Context | Max Output | Vision |
| :--- | :--- | :--- | :--- | :---: |
| Qwen4-Max | `qwen4-max` | 1M | 131072 | ✓ |
| Qwen3.8-Flash | `qwen3.8-flash` | 1M | 131072 | ✓ |
| Qwen3.8-Max | `qwen3.8-max` | 1M | 131072 | ✓ |
| Qwen3.7-Max | `qwen3.7-max` | 1M | 131072 | |
| Qwen3.7-Plus | `qwen3.7-plus` | 1M | 131072 | ✓ |
| DeepSeek V4.1 Flash | `deepseek-v4.1-flash-1017` | 1M | 384K | ✓ |
| DeepSeek V4 Pro | `deepseek-v4-pro-0813` | 1M | 384K | |
| DeepSeek V4 Flash | `deepseek-v4-flash-0731` | 1M | 384K | |
| GLM-5.2-Fast | `glm-5.2-fast-preview` | 1M | 128K | |
| GLM-5.2 | `glm-5.2` | 1M | 128K | |
| Qwen VL | `qwen3-vl-plus` | 262144 | 32768 | ✓ |

- `qwen3-vl-plus` is dynamically probed (1-token probe) and included when accepted by the gateway. Extra candidates can be probed via `MEOO_EXTRA_MODELS=id1,id2`.
- Models exposed only on Meoo's Agent endpoint (e.g. Kimi K3 / GLM-5.3 / MiniMax) are supported separately by [`magpie-plugin-meoo-agent`](https://github.com/RexVane/magpie-plugin-meoo-agent), which coexists cleanly alongside `meoo`.
- Exposes three reasoning effort levels: `low`, `medium`, and `high`.

### Points Balance & Daily Check-in (`auth.checkin`)

- **Balance card**: Displays active grant windows by source, earliest expiry (`runsOutAt` / `runsOut`), and plan edition.
- **Daily login rewards**:
  - **Read-only display**: Reads daily login quota from `/account/entitlement` (Free 500 / Lite 1000 / Pro 1500 / Max 2000 pts/day).
  - **Auto check-in**: Because Meoo's `GET /api/mc/entitlement/init` rejects OAuth Bearer tokens (`401 NEED_LOGIN`), auto check-in requires binding a `meoo.com` web cookie containing `oneday_sid` and `login_oneday_ticket`. The plugin verifies same-account `user_id` before saving, reports server-returned reward amounts dynamically, never falls back to Bearer, and preserves `webCookie` + `userId` across OAuth refreshes.

---

## ⚙️ Environment Variables & Development

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `MEOO_MAIN_SITE_URL` | `https://meoo.com` | OAuth & control-plane origin |
| `MEOO_GATEWAY_BASE_URL` | `https://api.meoo.host/meoo-ai/compatible-mode/v1` | OpenAI-compatible gateway URL |
| `MEOO_PROXY_HOME` | `~/.meoo-proxy` | `meoo-proxy` local session directory |

```bash
node --check index.mjs && node --check opencode.mjs && node --check opencode2.mjs
node tools/sync-icon.mjs --check
npm test
```

---

## 🤝 Acknowledgments & License

- **Maintainer**: [Fish-under-sea](https://github.com/Fish-under-sea)
- **Contributors & Upstream**:
  - [Chensy (elysia395)](https://github.com/elysia395) — Magpie provider plugin implementation ([FISH-DOCK-Plugins PR #35](https://github.com/Fish-under-sea/FISH-DOCK-Plugins/pull/35))
  - [ArmedHelicopter](https://github.com/ArmedHelicopter) — Web cookie binding & `auth.checkin` daily login rewards ([PR #7](https://github.com/Fish-under-sea/opencode-meoo-auth/pull/7))
  - [makise2060/magpie-meoo-auth](https://github.com/makise2060/magpie-meoo-auth) — Reference implementation for cookie verification & check-in semantics
  - [2239058652/dsh-meoo-connect](https://github.com/2239058652/dsh-meoo-connect) / [sangonomiya249/dsh-meoo](https://github.com/sangonomiya249/dsh-meoo) — Original OAuth PKCE & control-plane flow
  - [magpie-community/plugins](https://github.com/magpie-community/plugins) & [yetone/magpie](https://github.com/yetone/magpie) — `opencode2.mjs` adapter & host plugin contract

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for full upstream notices. Released under the [MIT License](LICENSE). Third-party integration; not affiliated with Meoo.
