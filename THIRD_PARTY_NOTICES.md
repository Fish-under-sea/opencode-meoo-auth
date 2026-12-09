# 第三方声明（THIRD_PARTY_NOTICES）

本包包含或衍生自下列第三方代码，均按其原始 MIT 许可证分发。

本包由 [FISH-DOCK-Plugins PR #35](https://github.com/Fish-under-sea/FISH-DOCK-Plugins/pull/35)（作者：Chensy / elysia395）的 Magpie 供应商插件落成独立 npm 包（维护：Fish-under-sea）；插件代码与结构出自该 PR。

## 1. dsh-meoo-connect

- 来源：https://github.com/2239058652/dsh-meoo-connect
- 上游基线：sangonomiya249/dsh-meoo `cf77e92`（独立维护衍生版）
- 许可证：MIT（原始版权归 sangonomiya249 及 dsh-meoo-connect 作者所有）
- 使用方式：`index.mjs` 中的 Meoo OAuth(PKCE) 流程、控制面
  （身份/项目/云服务 AK）、网关模型目录解析、兜底模型清单、CLI 请求头
  等逻辑由该项目的 `index.js` 移植而来，并适配 Magpie/OpenCode 的
  provider 插件契约（auth.loader / provider.models / methods）。

## 2. makise2060/magpie-meoo-auth（网页 Cookie 每日签到参考）

- 来源：https://github.com/makise2060/magpie-meoo-auth
- 基线：commit `172c65e`
- 许可证：MIT（版权归 makise2060 及其上游作者所有）
- 使用方式：「绑定网页 Cookie」与每日签到（`auth.checkin`）的设计与实现
  参考了该仓库 `index.mjs` 中的 Cookie 解析/校验（`normalizeCookieInput` /
  `parseCookiePairs` / `hasRequiredWebCookies` / `verifyWebCookieIdentity`）、
  `GET /api/mc/entitlement/init` 的签到语义、以及「按日幂等 / 今日已发」判定。
  本包仅复用必要逻辑并适配本项目现有控制面契约，未合并整个仓库；未引入其
  浏览器 Cookie 解密/CDP 采集部分。

## 3. magpie-community/plugins 的 opencode2.mjs 适配层

- 来源：https://github.com/magpie-community/plugins
  （`opencode-raccoon-auth` 包内同名字节）
- 许可证：MIT
- 使用方式：`opencode2.mjs` 为 OpenCode 2.x 适配层，按该仓库声明
  「每个包携带同一份字节」的约定整份复制，未做修改。该文件原样声明：
  它把 1.x 插件（auth.methods / config / provider.models / auth.loader）
  适配成 OpenCode 2.x 的 {id, setup(ctx)} 形态。

## 4. Meoo 秒悟官方品牌图标（icon.png）

- 来源：https://meoo.com/（官方站点图标资源）
- 使用方式：`icon.png` 与 `package.json` 中的 `magpie.icon` 仅用于在 Magpie / OpenCode
  插件界面及文档中标识 Meoo 供应商服务，商标与美术版权归 Meoo 秒悟官方所有；
  本项目为第三方集成，与 Meoo 官方无隶属关系。

MIT 许可证全文见本包 LICENSE 与上述各上游仓库。
