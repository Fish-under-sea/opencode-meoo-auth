# Changelog

所有重要版本变更记录在本文件中，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本。

## [1.6.1] - 2026-12-11

### Fixed
- 控制面请求指纹对齐官方 `@aliyun-meoo/cli` 0.5.8：`x-meoo-cli-version` 从写死的 0.5.6 升级为 0.5.8，并补上每请求唯一的 `x-meoo-request-id`（`cli_req_<uuid>`），降低被上游风控/兜底页拦截的概率（#10）。
- 控制面 HTTP 200 非 JSON 响应（阿里云 WAF 拦截页 / 前端 SPA 兜底页）不再被静默吞掉导致余额卡显示假「0 积分」，改为显式报错并附 content-type、trace-id 与脱敏响应片段（#10）。
- `auth.usage` 失败时返回 `{ error, windows }` 把可读原因交给宿主额度卡；登录态过期（`signIn: "expired"`）仍原样抛出供宿主标记重新登录（#10）。
- 直连网关的模型目录、候选模型探测与手填 AK 校验请求统一带 `user-agent: opencode/0.5.0`（与 #8 的 `gatewayFetch` 修复同值），补齐 WAF 环境下的裸 fetch 缺口。

### Added
- 新增 #10 回归单测：控制面指纹头、200 HTML 显式报错、usage 错误透出与过期抛出、网关直连 UA。

## [1.6.0] - 2026-12-09

### Added
- 新增 `qwen4-max` 模型规格（1M 上下文、131,072 最大输出、支持多模态图片输入）（#9）。
- 补全仓库根目录官方 Meoo 图标 `icon.png`，并在 `package.json` 中同步 `icon` 与 `magpie.icon`（`data:image/png;base64,...`），新增 `tools/sync-icon.mjs` 校验脚本与 `prepack` 钩子。
- 补全仓库规范文件（`CHANGELOG.md`、`.editorconfig`、`.gitattributes`、`.github/CONTRIBUTING.md`、Issue 与 PR 模板），更新 `THIRD_PARTY_NOTICES.md` 与双语 README 模型表。

### Fixed
- 在 `gatewayFetch()` 中统一设置 `user-agent: opencode/0.5.0`（保留 `Request` 原有其余请求头），避免 `magpie/*` User-Agent 触发 Meoo 网关前方阿里云 WAF 返回 HTTP 200 HTML 拦截页（#8）。
- 新增 `gatewayFetch()` User-Agent 覆写、`qwen4-max` 模型规格与图标一致性的离线单元测试。

## [1.5.0] - 2026-12-02

### Added
- 合并 #7：支持绑定 `meoo.com` 网页 Cookie 并通过 `auth.checkin` 对接官方每日登录签到（`GET /api/mc/entitlement/init`）。

### Fixed
- 修复 OAuth `auth.refresh()` 续期后丢弃 `userId` 的问题。
- 统一重构双语 `README.md` 与 `README.en.md`，补充按需维护状态徽章。

## [1.4.0] - 2026-11-24

### Added
- 合并 #2 / #3 / #4 并升级长会话请求体 1 MiB 字节精确瘦身策略（`shrinkChatBody` + 413 二次重试）。
- 声明 `rotating: true`、完善 `invalid_grant` 过期标记、修正 `persistOf` 错误处理，并按 `activeGrants` 来源拆条展示余额进度窗口。

## [1.3.0] - 2026-11-16

### Added
- 并行读取 `/account/points` 与 `/account/entitlement`，在余额卡只读展示每日登录赠送积分与今日到账状态。

## [1.2.1] - 2026-11-06

### Changed
- 补充上游作者与致谢信息。

## [1.2.0] - 2026-11-06

### Added
- 候选模型（如 `qwen3-vl-plus`）并发 1-token 探测并支持 `MEOO_EXTRA_MODELS`；余额窗口兼容旧版宿主纯文本展示。

## [1.1.0] - 2026-11-06

### Added
- 补齐模型规格表（1M 上下文与视觉能力标记）与积分余额卡。

## [1.0.0] - 2026-11-06

### Added
- 从 `FISH-DOCK-Plugins` PR #35 独立发布为 `@fish-under-sea/opencode-meoo-auth`。
