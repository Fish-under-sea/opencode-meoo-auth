# 贡献指南

感谢参与 `@fish-under-sea/opencode-meoo-auth` 的维护与改进！

## 本地验证

本包为零外部依赖的纯 Node.js（`>= 20`）ESM 模块。提交代码前请在仓库根目录执行：

```bash
node --check index.mjs && node --check opencode.mjs && node --check opencode2.mjs
node tools/sync-icon.mjs --check
npm test
```

## 修改约定

1. **保持零外部依赖**：仅使用 Node.js 内置模块，不引入第三方 npm 包。
2. **契约与安全边界**：
   - 不落地明文凭证文件，所有凭据交由宿主 `client.auth.set` 管理。
   - 不绕过 Meoo 计费与权限边界；网页 Cookie 与 OAuth Bearer 严格隔离。
3. **图标同步**：若更新根目录 `icon.png`，请运行 `node tools/sync-icon.mjs` 同步更新 `package.json` 的 `magpie.icon`。
4. **文档与测试**：新增模型规格、网关请求头或认证流程改动时，请同步补充 `test/offline.test.mjs` 离线单测与双语 `README.md` / `README.en.md`。
5. **提交规范**：推荐使用 Conventional Commits（如 `feat:`、`fix:`、`docs:`、`test:`）。
