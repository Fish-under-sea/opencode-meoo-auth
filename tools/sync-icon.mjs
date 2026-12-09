// 同步或校验 package.json 中的 magpie.icon（data URI）与根目录 icon.png 一致。
// Magpie/Atoll 宿主仅识别 https:// 或 data:image/ 开头的插件卡片图标。
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const pkgPath = join(root, "package.json")
const iconPath = join(root, "icon.png")

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
const b64 = readFileSync(iconPath).toString("base64")
const uri = `data:image/png;base64,${b64}`

// Magpie 插件图标上限为 1.5 MB 字符（3 << 19 字节）
if (uri.length > (3 << 19)) {
  console.error(`icon.png 的 data URI 过大：${(uri.length / 1024).toFixed(1)} KiB`)
  process.exit(1)
}

if (process.argv.includes("--check")) {
  const ok = pkg.magpie?.icon === uri
  console.log(ok ? "magpie.icon 与 icon.png 一致" : "magpie.icon 与 icon.png 不一致，请运行 node tools/sync-icon.mjs")
  process.exit(ok ? 0 : 1)
}

pkg.magpie ??= {}
pkg.magpie.icon = uri
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8")
console.log(`已同步 icon.png → package.json magpie.icon（${(uri.length / 1024).toFixed(1)} KiB）`)
