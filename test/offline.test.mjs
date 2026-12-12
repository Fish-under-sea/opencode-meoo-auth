// 离线测试：假 fetch + 假 client，不碰真实网络（浏览器登录的 loopback 回调用真实 fetch 打本机端口）。
// 覆盖：模型目录解析、AK 三种登录路径、项目选择、续期、loader/config 契约。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { MeooAuthPlugin, _internal } from "../index.mjs"

const {
  parseGatewayModels,
  manualKeySignIn,
  reuseSignIn,
  readLegacyState,
  pickProject,
  resolveServiceAk,
  currentAuth,
  renewToken: renewTokenInternal,
  shrinkChatBody,
  gatewayFetch,
  bytesOf,
  fetchGatewayModels,
  resetCatalogCache,
  configModels,
  runtimeModel,
  browserSignIn,
  clientIdFor,
  isStale,
  dailyLoginOf,
  normalizeCookieInput,
  parseCookiePairs,
  hasRequiredWebCookies,
  verifyWebCookieIdentity,
  beijingDayOf,
  hasDailyLoginGrantToday,
  bindCookieSignIn,
  controlCall,
} = _internal

const GATEWAY = "https://gw.test/meoo/v1"

// ---- 工具 -------------------------------------------------------------------

function fakeFetch(routes) {
  const calls = []
  const fn = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, init })
    for (const [match, reply] of routes) {
      if (typeof match === "string" ? url.includes(match) : match.test(url)) {
        const r = typeof reply === "function" ? await reply(url, init) : reply
        return r
      }
    }
    return new Response("no route: " + url, { status: 599 })
  }
  fn.calls = calls
  return fn
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

function fakeClient() {
  const saved = []
  return {
    saved,
    auth: {
      async set(arg) {
        saved.push({ id: arg?.path?.id, body: arg?.body })
        return { data: true }
      },
      async get() {
        return { data: undefined }
      },
    },
  }
}

const OK_TOKEN = { access_token: "acc-1", refresh_token: "ref-1", expires_in: 3600 }

// 控制面全链路的假后端：换票 → 身份 → 项目列表 → 云服务 environment → 网关 /models
function meooBackend({ identity, projects, env, cloudPosted, gatewayModels, gatewayStatus = 200 }) {
  let cloudCalls = 0
  return fakeFetch([
    [/\/oauth\/token/, () => json(OK_TOKEN)],
    [/\/account\/identity/, () => json({ data: identity })],
    [/\/projects\?/, () => json({ data: { list: projects } })],
    [/\/cloud\/environment/, () => json({ data: env ?? {} })],
    [/\/cloud$/, () => {
      cloudCalls++
      return cloudPosted ? json({ data: {} }) : new Response("no cloud", { status: 400 })
    }],
    [/\/models/, () => (gatewayStatus === 200 ? json({ models: gatewayModels }) : new Response("denied", { status: gatewayStatus }))],
  ])
}

/** 换上假 fetch 跑 fn(mock)；fn 拿到的第二个参数是真实 fetch（loopback 回调要用它）。 */
async function withFetch(fn, routes) {
  const real = globalThis.fetch
  const mock = fakeFetch(routes)
  globalThis.fetch = mock
  try {
    return await fn(mock, real)
  } finally {
    globalThis.fetch = real
  }
}

// ---- 模型目录 ---------------------------------------------------------------

test("parseGatewayModels：字符串条目、对象条目、models/data 两种包法、去重", () => {
  assert.deepEqual(parseGatewayModels({ models: ["glm-5.2", { id: "qwen3.8-max", name: "Qwen3.8-Max" }, "glm-5.2"] }).map((m) => [m.id, m.name]), [
    ["glm-5.2", "GLM-5.2"],
    ["qwen3.8-max", "Qwen3.8-Max"],
  ])
  assert.deepEqual(parseGatewayModels({ data: [{ id: "glm-5.2" }] })[0].name, "GLM-5.2")
  assert.deepEqual(parseGatewayModels({ data: [{ id: "whatever-x" }] })[0].name, "whatever-x")
  assert.deepEqual(parseGatewayModels({ data: [{ id: "m1", name: "M1", max_tokens: 8000 }] })[0].output, 8000)
  assert.deepEqual(parseGatewayModels({}), [])
})

test("fetchGatewayModels：带 AK 请求网关并缓存；目录外的候选各探一次", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  resetCatalogCache()
  await withFetch(async (fetchMock) => {
    const ms = await fetchGatewayModels("ak-1")
    assert.equal(ms.length, 2)
    assert.equal(fetchMock.calls[0].url, `${GATEWAY}/models`)
    assert.equal(fetchMock.calls[0].init.headers.authorization, "Bearer ak-1")
    // 目录外的候选（kimi/glm-5.3/minimax/vl…）各探一次；全被网关拒 → 一个都不补
    const probes = fetchMock.calls.filter((c) => c.url.includes("/chat/completions"))
    assert.ok(probes.length >= 6, `候选应该各探一次，实际 ${probes.length}`)
    for (const p of probes) assert.match(String(p.init.body), /"max_tokens":1/)
    // 第二次命中缓存，不再发请求
    const before = fetchMock.calls.length
    await fetchGatewayModels("ak-1")
    assert.equal(fetchMock.calls.length, before)
  }, [
    [/\/models/, () => json({ models: [{ id: "glm-5.2" }, { id: "qwen3.8-max" }] })],
    [/\/chat\/completions/, () => json({ error: { message: "unsupported" } }, 400)],
  ])
})

test("fetchGatewayModels：网关接受的目录外模型补进目录（qwen3-vl-plus），拒绝的不进", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  resetCatalogCache()
  await withFetch(async (fetchMock) => {
    const ms = await fetchGatewayModels("ak-1")
    const vl = ms.find((m) => m.id === "qwen3-vl-plus")
    assert.ok(vl, "视觉模型应该被补进目录")
    assert.equal(vl.context, 262_144)
    assert.equal(vl.output, 32_768)
    assert.equal(vl.image, true)
    // 文档里写了但网关不接的（Kimi/GLM-5.3/MiniMax）不该混进来
    assert.equal(ms.find((m) => m.id === "kimi-k3"), undefined)
    assert.equal(ms.find((m) => m.id === "glm-5.3"), undefined)
    const probe = fetchMock.calls.find((c) => c.url.includes("/chat/completions") && String(c.init.body).includes("qwen3-vl-plus"))
    assert.ok(probe, "应该探过 qwen3-vl-plus")
  }, [
    [/\/models/, () => json({ models: ["glm-5.2"] })],
    [/\/chat\/completions/, (url, init) => (String(init.body).includes("qwen3-vl-plus") ? json({ choices: [{ message: { content: "H" } }] }) : json({ error: { message: "当前仅支持配置模型" } }, 400))],
  ])
})

test("fetchGatewayModels：MEOO_EXTRA_MODELS 里的 id 也要过网关那一探", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  process.env.MEOO_EXTRA_MODELS = "my-private-model, qwen3-vl-plus"
  resetCatalogCache()
  try {
    await withFetch(async (fetchMock) => {
      const ms = await fetchGatewayModels("ak-1")
      assert.ok(ms.find((m) => m.id === "my-private-model"), "自己塞的 id 网关接了就应该出现")
      const probe = fetchMock.calls.find((c) => String(c.init.body).includes("my-private-model"))
      assert.ok(probe)
    }, [
      [/\/models/, () => json({ models: ["glm-5.2"] })],
      [/\/chat\/completions/, (url, init) => (String(init.body).includes("my-private-model") ? json({ choices: [] }) : json({ error: {} }, 400))],
    ])
  } finally {
    delete process.env.MEOO_EXTRA_MODELS
    resetCatalogCache()
  }
})

test("configModels/runtimeModel：规格表给出真实上限，视觉模型按图片能力", () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const cm = configModels()
  assert.equal(cm["glm-5.2"].name, "GLM-5.2")
  // 之前写死 200k，实际 GLM-5.2 是 1M 上下文 / 128K 输出
  assert.equal(cm["glm-5.2"].limit.context, 1_000_000)
  assert.equal(cm["glm-5.2"].limit.output, 128_000)
  assert.equal(cm["deepseek-v4-pro-0813"].limit.context, 1_000_000)
  assert.equal(cm["deepseek-v4-pro-0813"].limit.output, 384_000)
  assert.equal(cm["qwen3.8-max"].limit.output, 131_072)
  assert.equal(cm["qwen4-max"].name, "Qwen4-Max")
  assert.equal(cm["qwen4-max"].limit.context, 1_000_000)
  assert.equal(cm["qwen4-max"].limit.output, 131_072)
  assert.equal(cm["qwen4-max"].attachment, true)
  assert.deepEqual(cm["qwen4-max"].modalities.input, ["text", "image"])
  assert.equal(cm["glm-5.2"].tool_call, true)
  // 视觉模型：目录里没有，但规格表里有，预登录阶段就该看得见
  assert.equal(cm["qwen3-vl-plus"].limit.context, 262_144)
  assert.equal(cm["qwen3-vl-plus"].attachment, true)
  assert.deepEqual(cm["qwen3-vl-plus"].modalities.input, ["text", "image"])
  assert.equal(cm["glm-5.2"].attachment, false)
  // 思考档位三档：映射成 AI SDK 的 reasoningEffort
  assert.deepEqual(cm["glm-5.2"].variants, {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
  })
  const provider = { id: "meoo" }
  const rm = runtimeModel(provider, { id: "glm-5.2", name: "GLM-5.2" })
  assert.equal(rm.providerID, "meoo")
  assert.equal(rm.api.npm, "@ai-sdk/openai-compatible")
  assert.equal(rm.api.url, GATEWAY)
  assert.equal(rm.capabilities.toolcall, true)
  assert.equal(rm.limit.context, 1_000_000)
  // 目录里的未知 id 走保守默认，不把 1M 乱许出去
  const unk = runtimeModel(provider, { id: "brand-new-model" })
  assert.equal(unk.limit.context, 200_000)
  assert.equal(unk.limit.output, 64_000)
  assert.equal(unk.capabilities.input.image, false)
  assert.deepEqual(rm.variants, {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
  })
})

// ---- 手填 AK ----------------------------------------------------------------

test("manualKeySignIn：meoo_ak_ 前缀被拒绝，合法 AK 通过网关校验后保存", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const m = manualKeySignIn()
  assert.equal(m.method, "code")

  const empty = await m.callback("  ")
  assert.equal(empty.type, "failed")

  const userKey = await m.callback("meoo_ak_abcdef")
  assert.equal(userKey.type, "failed")
  assert.match(userKey.error, /用户 Key/)

  await withFetch(async (fetchMock) => {
    const ok = await m.callback("meoo_project_service_v1.abc")
    assert.equal(ok.type, "success")
    assert.equal(ok.key, "meoo_project_service_v1.abc")
    assert.match(fetchMock.calls[0].url, /\/models$/)
    assert.equal(fetchMock.calls[0].init.headers.authorization, "Bearer meoo_project_service_v1.abc")
  }, [[/\/models/, () => json({ models: ["glm-5.2"] })]])

  await withFetch(async () => {
    const bad = await m.callback("meoo_project_service_v1.wrong")
    assert.equal(bad.type, "failed")
    assert.match(bad.error, /被网关拒绝/)
  }, [[/\/models/, () => new Response("no", { status: 401 })]])
})

// ---- 本机登录态复用 -----------------------------------------------------------

test("readLegacyState：dsh 优先、proxy 互填、两处都没有返回 null", async () => {
  const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "meoo-test-"))
  try {
    mkdirSync(join(dir, "proxy"), { recursive: true })
    const stateFile = join(dir, "state.json")
    const proxyFile = join(dir, "proxy", "config.json")
    writeFileSync(stateFile, JSON.stringify({ refreshToken: "ref-dsh", username: "陈同学", projectUrlId: "proj-a", serviceAk: null, accessExpiresAt: 0 }))
    writeFileSync(proxyFile, JSON.stringify({ refreshToken: "ref-proxy", serviceAk: "meoo_project_service_v1.p", serviceAkProjectId: "proj-b" }))

    const onlyDsh = readLegacyState({ dshState: stateFile, proxyConfig: join(dir, "nope.json") })
    assert.equal(onlyDsh.refreshToken, "ref-dsh")
    assert.equal(onlyDsh.username, "陈同学")
    assert.equal(onlyDsh.projectUrlId, "proj-a")
    assert.equal(onlyDsh.serviceAk, null)

    const onlyProxy = readLegacyState({ dshState: join(dir, "nope.json"), proxyConfig: proxyFile })
    assert.equal(onlyProxy.refreshToken, "ref-proxy")
    assert.equal(onlyProxy.serviceAk, "meoo_project_service_v1.p")
    assert.equal(onlyProxy.apiBase, "https://meoo.com")

    const none = readLegacyState({ dshState: join(dir, "nope.json"), proxyConfig: join(dir, "also-nope.json") })
    assert.equal(none, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reuseSignIn：没有任何本机登录态 → 失败并说明找过哪里", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "meoo-test-"))
  const origDsh = process.env.DSH_HOME
  const origProxy = process.env.MEOO_PROXY_HOME
  process.env.DSH_HOME = join(dir, "empty-dsh")
  process.env.MEOO_PROXY_HOME = join(dir, "empty-proxy")
  try {
    const missing = await reuseSignIn().callback()
    assert.equal(missing.type, "failed")
    assert.match(missing.error, /未找到本机 Meoo 登录态/)
  } finally {
    if (origDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origDsh
    if (origProxy === undefined) delete process.env.MEOO_PROXY_HOME
    else process.env.MEOO_PROXY_HOME = origProxy
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reuseSignIn：带 refresh token 的旧登录态会续期并解析 AK", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const { mkdtempSync, writeFileSync, rmSync, mkdirSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "meoo-test-"))
  const origDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    mkdirSync(join(dir, "meoo"), { recursive: true })
    writeFileSync(join(dir, "meoo", "state.json"), JSON.stringify({
      apiBaseUrl: "https://meoo.com",
      refreshToken: "ref-reuse",
      accessToken: "acc-old",
      accessExpiresAt: 0, // 已过期 → 触发续期
      username: "陈同学",
      projectUrlId: "proj-a",
    }))
    const backend = meooBackend({
      identity: { name: "陈同学", user_id: "u1", project_url_id: "proj-a" },
      projects: [{ url_id: "proj-a", name: "默认" }],
      env: { meooProjectApiKey: "meoo_project_service_v1.new" },
      gatewayModels: [{ id: "glm-5.2" }],
    })
    const prev = globalThis.fetch
    globalThis.fetch = backend
    try {
      const result = await reuseSignIn().callback()
      assert.equal(result.type, "success", JSON.stringify(result))
      assert.equal(result.username, "陈同学")
      assert.equal(result.access, "acc-1") // 续期后的 token
      assert.equal(result.serviceAk, "meoo_project_service_v1.new")
      assert.equal(result.projectUrlId, "proj-a")
      // 续期请求打到 OAuth token 端点
      assert.ok(backend.calls.some((c) => c.url.endsWith("/oauth/token")))
    } finally {
      globalThis.fetch = prev
    }
  } finally {
    process.env.DSH_HOME = origDshHome
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 项目选择与 AK 解析 --------------------------------------------------------

const AUTH = { apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-cur", expires: Date.now() + 3600_000 }

test("pickProject：显式 > 记录 > 身份默认 > 唯一项目；多项目报错列出可选项", async () => {
  await withFetch(async () => {
    assert.equal(await pickProject({ client: null }, AUTH, "explicit-1"), "explicit-1")
    assert.equal(await pickProject({ client: null }, { ...AUTH, projectUrlId: "saved" }), "saved")
  }, [])

  // 身份有默认项目
  await withFetch(async () => {
    assert.equal(await pickProject({ client: null }, AUTH), "from-identity")
  }, [
    [/\/account\/identity/, () => json({ data: { name: "陈同学", project_url_id: "from-identity" } })],
  ])

  // 多个项目 → 报错并列出
  await withFetch(async () => {
    await assert.rejects(() => pickProject({ client: null }, AUTH), (e) => {
      assert.match(e.message, /多个项目/)
      assert.match(e.message, /p1（A）/)
      assert.match(e.message, /p2（B）/)
      return true
    })
  }, [
    [/\/account\/identity/, () => json({ data: { project_url_id: null } })],
    [/\/projects\?/, () => json({ data: { list: [{ url_id: "p1", name: "A" }, { url_id: "p2", name: "B" }] } })],
  ])

  // 没有项目 → 自动创建（先带名字，失败退回空请求体）
  await withFetch(async (fetchMock) => {
    assert.equal(await pickProject({ client: null }, AUTH), "new-1")
    const posts = fetchMock.calls.filter((c) => c.init.method === "POST" && c.url.endsWith("/projects"))
    assert.equal(posts.length, 1)
    assert.deepEqual(JSON.parse(posts[0].init.body), { name: "AI 服务" })
  }, [
    [/\/account\/identity/, () => json({ data: { project_url_id: null } })],
    [/\/projects\?/, () => json({ data: { list: [] } })],
    [/\/projects$/, () => json({ data: { url_id: "new-1", name: "AI 服务" } })],
  ])

  // 自动创建也失败 → 报错提示手动建项目
  await withFetch(async () => {
    await assert.rejects(() => pickProject({ client: null }, AUTH), /自动创建也失败/)
  }, [
    [/\/account\/identity/, () => json({ data: { project_url_id: null } })],
    [/\/projects\?/, () => json({ data: { list: [] } })],
    [/\/projects$/, () => new Response("denied", { status: 400 })],
  ])

  // 唯一项目 → 直接选它
  await withFetch(async () => {
    assert.equal(await pickProject({ client: null }, AUTH), "only-1")
  }, [
    [/\/account\/identity/, () => json({ data: { project_url_id: null } })],
    [/\/projects\?/, () => json({ data: { list: [{ url_id: "only-1", name: "唯一" }] } })],
  ])
})

test("resolveServiceAk：environment 有 AK 直接用；没有就自动开通云服务再取", async () => {
  await withFetch(async (fetchMock) => {
    const r1 = await resolveServiceAk({ client: null }, AUTH, { projectUrlId: "p1" })
    assert.equal(r1.ak, "meoo_project_service_v1.env")
    assert.equal(r1.urlId, "p1")
    assert.equal(fetchMock.calls.filter((c) => c.url.includes("/cloud/environment")).length, 1)
    assert.equal(fetchMock.calls.filter((c) => c.init.method === "POST" && c.url.endsWith("/cloud")).length, 0)
  }, [
    [/\/cloud\/environment/, () => json({ data: { meooProjectApiKey: "meoo_project_service_v1.env" } })],
  ])

  await withFetch(async (fetchMock) => {
    const r2 = await resolveServiceAk({ client: null }, AUTH, { projectUrlId: "p1" })
    assert.equal(r2.ak, "meoo_project_service_v1.after")
    assert.equal(fetchMock.calls.filter((c) => c.init.method === "POST" && c.url.endsWith("/cloud")).length, 1)
  }, (() => {
    const posts = { n: 0 }
    return [
      [/\/cloud\/environment/, () => json({ data: posts.n ? { meooProjectApiKey: "meoo_project_service_v1.after" } : {} })],
      [/\/cloud$/, () => {
        posts.n++
        return json({ data: {} })
      }],
    ]
  })())

  await withFetch(async () => {
    await assert.rejects(() => resolveServiceAk({ client: null }, AUTH, { projectUrlId: "p1" }), /还没开通 Meoo AI 服务/)
  }, [
    [/\/cloud\/environment/, () => json({ data: {} })],
    [/\/cloud$/, () => new Response("denied", { status: 400 })],
  ])

  // Meoo 的业务错误走 HTTP 200 + success:false（如 QUOTA_EXCEEDED），错误信息要透传出来
  await withFetch(async () => {
    await assert.rejects(
      () => resolveServiceAk({ client: null }, AUTH, { projectUrlId: "p1" }),
      (e) => {
        assert.match(e.message, /还没开通 Meoo AI 服务/)
        assert.match(e.message, /实例数已达上限/)
        return true
      },
    )
  }, [
    [/\/cloud\/environment/, () => json({ data: { enabled: false, instance: null } })],
    [/\/cloud$/, () => json({ success: false, errCode: "QUOTA_EXCEEDED", message: "云服务实例数已达上限，请提醒升级套餐或释放实例后再试。" })],
  ])
})

// ---- 续期 -------------------------------------------------------------------

test("currentAuth：新鲜 token 原样返回；过期走续期并持久化", async () => {
  const fresh = { ...AUTH, expires: Date.now() + 1800_000 }
  const client = fakeClient()
  const r1 = await currentAuth({ client }, fresh)
  assert.equal(r1.didRenew, false)
  assert.equal(r1.a.access, "acc-1")
  assert.equal(client.saved.length, 0)

  const stale = { ...AUTH, expires: Date.now() - 1000, access: "acc-old", refresh: "ref-stale-only" }
  await withFetch(async () => {
    const r2 = await currentAuth({ client }, stale)
    assert.equal(r2.didRenew, true)
    assert.equal(r2.a.access, "acc-1")
    assert.equal(r2.a.refresh, "ref-1")
    assert.equal(client.saved.length, 1)
    assert.equal(client.saved[0].id, "meoo")
    assert.equal(client.saved[0].body.access, "acc-1")
  }, [[/\/oauth\/token/, () => json(OK_TOKEN)]])

  await assert.rejects(() => currentAuth({ client }, { ...AUTH, refresh: "", access: "x", expires: Date.now() - 1000 }), (e) => e.signIn === "expired")
})

test("isStale：没有 expires 视为过期（与 dsh 的 ensureAccessToken 语义一致）", () => {
  assert.equal(isStale({ expires: 0, access: "x" }), true)
  assert.equal(isStale({ expires: Date.now() + 120_000 }), false)
  assert.equal(isStale({ expires: Date.now() + 10_000 }), true) // 60 秒提前量内算临期
})

test("clientIdFor：meoo.com 用生产 client_id，其他用测试", () => {
  assert.equal(clientIdFor("https://meoo.com"), "meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh")
  assert.equal(clientIdFor("https://meoo-dev.example"), "meoo_app_SFNvmHUFNePxyyfGjCd9hyaE")
})

// ---- 插件契约（magpie 1.x host 的入口）----------------------------------------

async function plugin(client = fakeClient()) {
  const hooks = await MeooAuthPlugin({ client })
  return { hooks, client }
}

test("config：注册 meoo provider（name/npm/api/兜底模型）", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const { hooks } = await plugin()
  const config = {}
  await hooks.config(config)
  const p = config.provider.meoo
  // 外层显示名只给短名，完整包名由宿主的插件 spec 呈现（@fish-under-sea/opencode-meoo-auth）。
  assert.equal(p.name, "Meoo")
  assert.equal(p.npm, "@ai-sdk/openai-compatible")
  assert.equal(p.api, GATEWAY)
  assert.ok(p.models["glm-5.2"])
})

test("provider.models：api 账号用 key，失败回落原模型表", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  resetCatalogCache()
  const { hooks } = await plugin()
  const provider = { id: "meoo", models: { "fallback-1": { name: "F1" } } }

  await withFetch(async (fetchMock) => {
    const ms = await hooks.provider.models(provider, { auth: { type: "api", key: "meoo_project_service_v1.k" } })
    assert.ok(ms["glm-5.2"])
    assert.equal(fetchMock.calls[0].init.headers.authorization, "Bearer meoo_project_service_v1.k")
  }, [[/\/models/, () => json({ models: [{ id: "glm-5.2", name: "GLM-5.2" }] })]])

  // 网关挂了（先清缓存强制重发）→ 回落 provider.models
  resetCatalogCache()
  await withFetch(async () => {
    const ms = await hooks.provider.models(provider, { auth: { type: "api", key: "meoo_project_service_v1.k" } })
    assert.deepEqual(ms, provider.models)
  }, [[/\/models/, () => new Response("x", { status: 500 })]])

  // 没有可用的 auth → 原样返回
  const none = await hooks.provider.models(provider, {})
  assert.deepEqual(none, provider.models)
})

test("loader：api 账号给 baseURL+apiKey；oauth 账号续期后用缓存的 AK", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const client = fakeClient()
  const { hooks } = await plugin(client)

  const l1 = await hooks.auth.loader(async () => ({ type: "api", key: "meoo_project_service_v1.k" }))
  assert.equal(l1.baseURL, GATEWAY)
  assert.equal(l1.apiKey, "meoo_project_service_v1.k")
  assert.equal(typeof l1.fetch, "function")

  const staleAuth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-loader",
    expires: Date.now() - 1000, projectUrlId: "proj-a", serviceAk: "meoo_project_service_v1.cached", serviceAkProjectId: "proj-a",
  }
  const backend = meooBackend({ identity: {}, projects: [], env: {}, gatewayModels: [] })
  const prev = globalThis.fetch
  globalThis.fetch = backend
  try {
    const l2 = await hooks.auth.loader(async () => staleAuth)
    assert.equal(l2.baseURL, GATEWAY)
    assert.equal(l2.apiKey, "meoo_project_service_v1.cached") // serviceAk 与项目匹配 → 用缓存
    assert.equal(client.saved.length, 1) // 续期结果持久化
    assert.equal(client.saved[0].body.access, "acc-1")
  } finally {
    globalThis.fetch = prev
  }
})

test("loader：登录态彻底过期时返回合成 401 fetch，让宿主提示重新登录", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const { hooks } = await plugin()
  const l = await hooks.auth.loader(async () => ({ type: "oauth", access: "acc", refresh: "", expires: Date.now() - 1000 }))
  assert.equal(typeof l.fetch, "function")
  const res = await l.fetch("https://irrelevant")
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.type, "authentication_error")
})

test("refresh 钩子：oauth 账号续期并保留 AK/项目字段；api 账号不适用", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const client = fakeClient()
  const { hooks } = await plugin(client)
  assert.equal(await hooks.auth.refresh({ type: "api", key: "k" }), undefined)

  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-refresh",
    expires: Date.now() - 1000, serviceAk: "ak", serviceAkProjectId: "proj-a", projectUrlId: "proj-a",
  }
  await withFetch(async () => {
    const next = await hooks.auth.refresh(auth)
    assert.equal(next.access, "acc-1")
    assert.equal(next.refresh, "ref-1")
    assert.equal(next.serviceAk, "ak")
    assert.equal(next.apiBase, "https://meoo.test")
    assert.equal(client.saved.length, 1)
  }, [[/\/oauth\/token/, () => json(OK_TOKEN)]])
})

// ---- 续期失败与存回宿主 -----------------------------------------------------

test("auth hook：声明 rotating（Meoo 每次续期都换新的 refresh token）", async () => {
  // 实测 2026-11：登录时的 refresh token 指纹在一次自动续期后就变了。旧的立刻
  // 作废，所以这个登录态不能被复制出去并行续期。
  const { hooks } = await plugin()
  assert.equal(hooks.auth.rotating, true)
  assert.equal(typeof hooks.auth.refreshLead, "number")
})

test("refresh 钩子：invalid_grant 抛 signIn 'expired'，让宿主标记重新登录而不是无限重试", async () => {
  // 报障场景：Meoo 对已作废的 refresh token 回 HTTP 400 invalid_grant。
  // 宿主只有读到错误的 signIn:"expired" 才会把账号标为失效并停止退避重试。
  const { hooks } = await plugin()
  const auth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-dead", expires: Date.now() - 1000 }
  await withFetch(async () => {
    await assert.rejects(() => hooks.auth.refresh(auth), (e) => {
      assert.equal(e.signIn, "expired")
      assert.equal(e.code, "invalid_grant")
      assert.match(e.message, /invalid_grant/)
      return true
    })
  }, [[/\/oauth\/token/, () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } })]])
})

test("refresh 钩子：瞬时失败（非 invalid_grant）不标 expired，可退避重试", async () => {
  const { hooks } = await plugin()
  const auth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-tmp", expires: Date.now() - 1000 }
  await withFetch(async () => {
    await assert.rejects(() => hooks.auth.refresh(auth), (e) => {
      assert.equal(e.signIn, undefined)
      assert.doesNotMatch(e.message, /invalid_grant/)
      return true
    })
  }, [[/\/oauth\/token/, () => new Response("temporary", { status: 500 })]])
})

/** 一个 auth.set 会失败的 client：模拟宿主写不进 plugin-auth.json。 */
function failingClient(why = "disk full") {
  return {
    saved: [],
    auth: {
      async set() {
        throw new Error(why)
      },
      async get() {
        return { data: undefined }
      },
    },
  }
}

test("续期后存不回宿主：persistOf 报错并标 expired，不再静默丢凭据", async () => {
  // 换票成功但 auth.set 抛错：这一代凭据不能当没发生——否则下一次会带已经作废的
  // 旧 token 去换票，得到 invalid_grant。persistOf 把错误报出来并带 signIn:"expired"。
  const { hooks } = await plugin(failingClient())
  const auth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-fail", expires: Date.now() - 1000 }
  await withFetch(async () => {
    await assert.rejects(() => hooks.auth.refresh(auth), (e) => {
      assert.equal(e.signIn, "expired")
      assert.match(e.message, /没能存回宿主/)
      return true
    })
  }, [[/\/oauth\/token/, () => json(OK_TOKEN)]])
})

test("续期后存不回宿主：这一代 token 不进缓存，再续一次会重新换票", async () => {
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-nostore2",
    expires: Date.now() - 1000,
  }
  await withFetch(async (fetchMock) => {
    // 第一次：换票成功，但存不回宿主
    await assert.rejects(() => renewTokenInternal(auth, async () => {
      throw new Error("no space left on device")
    }))
    // 第二次（60 秒缓存期内）：如果没落盘的那一代被缓存了，这里会直接拿缓存、
    // 不再换票，并假装成功。正确的行为是不信任它，重新走一次换票。
    const saved = []
    await renewTokenInternal(auth, async (merged) => {
      saved.push(merged)
    })
    const tokenCalls = fetchMock.calls.filter((c) => c.url.endsWith("/oauth/token"))
    assert.equal(tokenCalls.length, 2, "存不回宿主的那一代不能被缓存复用")
    assert.equal(saved.length, 1)
  }, [[/\/oauth\/token/, () => json(OK_TOKEN)]])
})

test("解析出的 AK 存不回宿主时不拖垮这次操作（AK 已经在手上）", async () => {
  const { hooks } = await plugin(failingClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, projectUrlId: "proj-a",
  }
  await withFetch(async () => {
    // AK 已经解析出来并能用，存不住只是下次要再解析一次，不该报错
    const l = await hooks.auth.loader(async () => auth)
    assert.equal(l.apiKey, "meoo_project_service_v1.env")
  }, [
    [/\/cloud\/environment/, () => json({ data: { meooProjectApiKey: "meoo_project_service_v1.env" } })],
  ])
})

// ---- 请求体瘦身（Meoo 网关 1 MiB 硬上限）------------------------------------

test("shrinkChatBody：不超限原引用返回；超限删最旧消息、保留 system 与最后一条", () => {
  const small = { messages: [{ role: "user", content: "hi" }] }
  assert.equal(shrinkChatBody(small), small)

  const body = {
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "第一问".repeat(80) },
      { role: "assistant", content: "第一答".repeat(80) },
      { role: "user", content: "最后一问" },
    ],
  }
  const out = shrinkChatBody(body, 200)
  assert.equal(out.messages[0].role, "system")
  assert.equal(out.messages.at(-1).content, "最后一问")
  assert.ok(out.messages.length < body.messages.length, "最旧的非 system 消息应被删掉")
  assert.ok(bytesOf(out) <= 200, `应压到上限内，实际 ${bytesOf(out)}`)
})

test("shrinkChatBody：删最旧消息时不留下孤儿 tool 消息", () => {
  // assistant 带 tool_calls 时，它后面的 tool 结果必须跟着一起删，否则网关会拒绝
  // 一条没有主人的 tool 消息。
  const body = {
    messages: [
      { role: "system", content: "s" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "工具结果".repeat(300) },
      { role: "assistant", content: "结论".repeat(300) },
      { role: "user", content: "final" },
    ],
  }
  const out = shrinkChatBody(body, 200)
  assert.equal(out.messages.at(-1).content, "final")
  const hasTool = out.messages.some((m) => m.role === "tool" && m.tool_call_id === "c1")
  const hasCall = out.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.some((t) => t.id === "c1"))
  assert.ok(!hasTool || hasCall, "不能留下没有主人的 tool 消息")
  assert.ok(bytesOf(out) <= 200, `应压到上限内，实际 ${bytesOf(out)}`)
})

test("shrinkChatBody：超限时去掉非最后一条的图片、保留最后一条图片", () => {
  const img = "data:image/png;base64," + "A".repeat(400)
  const body = {
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: [{ type: "text", text: "看这张图" }, { type: "image_url", image_url: { url: img } }] },
      { role: "user", content: [{ type: "text", text: "再看这张" }, { type: "image_url", image_url: { url: img } }] },
    ],
  }
  // 图片是最大头：历史里的先去掉，最后一条的保留。
  const out = shrinkChatBody(body, 800)
  assert.equal(out.messages.length, 3, "三条消息都应保留（图片去掉后已达标）")
  assert.equal(out.messages[1].content.filter((p) => p.type === "image_url").length, 0, "历史里的图片应被去掉")
  assert.equal(out.messages[2].content.filter((p) => p.type === "image_url").length, 1, "最后一条的图片应保留")
  assert.ok(bytesOf(out) <= 800, `应压到上限内，实际 ${bytesOf(out)}`)
})

test("gatewayFetch：超限 chat 请求发出前压到安全水位", async () => {
  const enc = new TextEncoder()
  const sent = []
  const inner = async (url, init = {}) => {
    const n = enc.encode(init.body ?? "").length
    sent.push(n)
    // 模拟网关：超过 1 MiB 硬上限回 413，否则 200
    return n > 1_048_000 ? new Response("too large", { status: 413 }) : new Response("ok", { status: 200 })
  }
  const prev = globalThis.fetch
  globalThis.fetch = inner
  try {
    const f = gatewayFetch()
    // 原始 body 约 1.1 MB，超过 900KB 安全水位，也超过 1 MiB 硬上限
    const big = { model: "m", messages: [{ role: "user", content: "A".repeat(1_100_000) }] }
    const res = await f("https://gw.test/chat/completions", { method: "POST", body: JSON.stringify(big) })
    assert.equal(res.status, 200)
    assert.equal(sent.length, 1, "压到安全水位后一次就该过")
    assert.ok(sent[0] < 1_000_000, `发出的 body 应压到硬上限内，实际 ${sent[0]}`)
  } finally {
    globalThis.fetch = prev
  }
})

test("gatewayFetch：网关仍回 413 时再压一轮重试", async () => {
  const enc = new TextEncoder()
  const sent = []
  let calls = 0
  const inner = async (url, init = {}) => {
    calls++
    const n = enc.encode(init.body ?? "").length
    sent.push(n)
    // 第一次故意 413（模拟网关更严），第二次放行
    return calls === 1 ? new Response("too large", { status: 413 }) : new Response("ok", { status: 200 })
  }
  const prev = globalThis.fetch
  globalThis.fetch = inner
  try {
    const f = gatewayFetch()
    const big = {
      model: "m",
      messages: Array.from({ length: 20 }, (_, i) => ({
        role: "user",
        content: String.fromCharCode(65 + (i % 26)).repeat(100_000),
      })),
    }
    const res = await f("https://gw.test/chat/completions", { method: "POST", body: JSON.stringify(big) })
    assert.equal(res.status, 200)
    assert.equal(sent.length, 2, "第一次 413 后应重试一次")
    assert.ok(sent[1] < sent[0], "重试的 body 应比第一次更小")
  } finally {
    globalThis.fetch = prev
  }
})

test("gatewayFetch：强制覆写 user-agent 为 opencode/0.5.0，并保留其余请求头", async () => {
  const seen = []
  const prev = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url, headers: new Headers(init.headers) })
    return new Response("ok", { status: 200 })
  }
  try {
    const f = gatewayFetch()
    await f("https://gw.test/models", { headers: { "user-agent": "magpie/2.3.0", authorization: "Bearer ak-1" } })
    const req = new Request("https://gw.test/chat/completions", {
      method: "POST",
      headers: { "user-agent": "magpie/2.3.0", "x-custom": "keep" },
      body: JSON.stringify({ model: "qwen4-max", messages: [{ role: "user", content: "hi" }] }),
    })
    await f(req)
    assert.equal(seen[0].headers.get("user-agent"), "opencode/0.5.0")
    assert.equal(seen[0].headers.get("authorization"), "Bearer ak-1")
    assert.equal(seen[1].headers.get("user-agent"), "opencode/0.5.0")
    assert.equal(seen[1].headers.get("x-custom"), "keep")
  } finally {
    globalThis.fetch = prev
  }
})

test("package.json：magpie.icon 与根目录官方 icon.png 保持一致", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const iconB64 = readFileSync(new URL("../icon.png", import.meta.url)).toString("base64")
  assert.equal(pkg.icon, "./icon.png")
  assert.equal(pkg.magpie?.icon, `data:image/png;base64,${iconB64}`)
})

// ---- 余额（usage）-----------------------------------------------------------

test("dailyLoginOf：按 typeCode/typeName 找权益；0 或缺失不算；-1 表示不限", () => {
  assert.deepEqual(dailyLoginOf({ benefits: [{ typeCode: "daily_login", quota: 2000, unit: "积分" }] }), { quota: 2000, unit: "积分" })
  assert.deepEqual(dailyLoginOf({ benefits: [{ typeName: "每日登录赠送积分", quota: 500 }] }), { quota: 500, unit: "积分" })
  assert.deepEqual(dailyLoginOf({ benefits: [{ typeCode: "daily_login", quota: -1, unit: "点" }] }), { quota: -1, unit: "点" })
  assert.equal(dailyLoginOf({ benefits: [{ typeCode: "daily_login", quota: 0 }] }), null)
  assert.equal(dailyLoginOf({ benefits: [{ typeCode: "daily_login" }] }), null)
  assert.equal(dailyLoginOf({ benefits: [{ typeCode: "supabase_count", quota: 1 }] }), null)
  assert.equal(dailyLoginOf({}), null)
  assert.equal(dailyLoginOf(null), null)
})

test("usage：按赠送来源给出带进度条的数量窗口（不再重复一条钱包窗口）", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = {
    data: {
      account: { availableBalance: 11228, frozenBalance: 0, totalGranted: 12000, totalConsumed: 772, totalExpired: 0 },
      activeGrants: [
        {
          sourceType: "SUBSCRIPTION", sourceTypeName: "订阅赠送积分",
          totalInitialAmount: 5000, totalRemainingAmount: 5000,
          grantDetails: [{ remainingAmount: 5000, effectiveDate: "2026-11-13T00:00:00", expiresDate: "2026-12-13T00:00:00" }],
        },
        {
          sourceType: "DAILY_LOGIN", sourceTypeName: "登录赠送积分",
          totalInitialAmount: 2000, totalRemainingAmount: 1228,
          grantDetails: [{ remainingAmount: 1228, effectiveDate: "2026-11-13T09:02:46.937", expiresDate: "2026-11-19T23:59:59" }],
        },
        {
          sourceType: "INVITE_REWARD", sourceTypeName: "邀请奖励积分",
          totalInitialAmount: 5000, totalRemainingAmount: 5000,
          grantDetails: [{ remainingAmount: 5000, expiresDate: "2026-12-13T23:59:59" }],
        },
      ],
    },
  }
  await withFetch(async (mock) => {
    const u = await hooks.auth.usage(async () => auth)
    assert.equal(u.user, "Fishundersea")
    assert.equal(u.balance, "11,228 积分")
    // 不再有「积分」钱包窗口：余额只由顶层 balance 显示一次
    assert.equal(u.windows.length, 3)
    assert.ok(u.windows.every((w) => w.name !== "积分" && w.balance === undefined))
    // 每个赠送来源一条数量窗口：limit/amount/used 齐全，宿主才画进度条
    const [sub, login, invite] = u.windows
    assert.deepEqual(sub, {
      name: "订阅赠送积分", used: 0, amount: 0, limit: 5000, unit: "积分",
      display: "剩 5,000 / 5,000 积分", runsOutAt: "2026-12-13", runsOut: 5000,
    })
    assert.equal(login.name, "登录赠送积分")
    assert.equal(login.amount, 772)
    assert.equal(login.limit, 2000)
    assert.equal(login.display, "剩 1,228 / 2,000 积分")
    assert.ok(Math.abs(login.used - 38.6) < 1e-9)
    assert.equal(login.runsOutAt, "2026-11-19")
    assert.equal(login.runsOut, 1228)
    assert.equal(invite.name, "邀请奖励积分")
    // 各来源总量之和 = 发放总量，剩余之和 = 账户余额
    assert.equal(sub.limit + login.limit + invite.limit, 12000)
    assert.equal(sub.amount + login.amount + invite.amount + 11228, 12000)
    assert.equal(u.plan, "个人版")
    const call = mock.calls.find((c) => c.url.includes("/account/points"))
    assert.equal(call.init.headers.authorization, "Bearer acc-1")
  }, [[/\/account\/points/, () => json(points)], [/\/account\/identity/, () => json({ data: { edition: "personal" } })]])
})

test("usage：runsOut 取最早作废那一笔的剩余量", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = {
    data: {
      account: { availableBalance: 1000, frozenBalance: 0, totalGranted: 1000, totalConsumed: 0 },
      activeGrants: [
        {
          sourceType: "SUBSCRIPTION", sourceTypeName: "订阅赠送积分",
          totalInitialAmount: 1000, totalRemainingAmount: 1000,
          grantDetails: [
            { remainingAmount: 300, expiresDate: "2026-11-20T00:00:00" },
            { remainingAmount: 700, expiresDate: "2026-12-01T00:00:00" },
          ],
        },
      ],
    },
  }
  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    const row = u.windows[0]
    assert.equal(row.runsOutAt, "2026-11-20")
    assert.equal(row.runsOut, 300)
    assert.equal(row.display, "剩 1,000 / 1,000 积分")
  }, [[/\/account\/points/, () => json(points)]])
})

test("usage：没有批次明细时退回聚合用量窗口", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = {
    data: {
      account: { availableBalance: 58848, frozenBalance: 0, totalGranted: 65000, totalConsumed: 2152 },
      activeGrants: [],
    },
  }
  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    assert.equal(u.windows.length, 1)
    const bar = u.windows[0]
    assert.equal(bar.name, "积分用量")
    assert.equal(bar.amount, 2152)
    assert.equal(bar.limit, 58848 + 2152)
    assert.equal(bar.display, "2,152 / 61,000 积分")
    assert.ok(Math.abs(bar.used - (2152 / 61000) * 100) < 1e-9)
  }, [[/\/account\/points/, () => json(points)]])
})

test("usage：权益接口不可用时余额卡照常，不显示每日登录窗口", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = { data: { account: { availableBalance: 1200, frozenBalance: 0, totalGranted: 1200, totalConsumed: 0 } } }
  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    assert.equal(u.balance, "1,200 积分")
    assert.equal(u.windows.find((w) => w.name === "每日登录"), undefined)
  }, [[/\/account\/points/, () => json(points)], [/\/account\/entitlement/, () => new Response("denied", { status: 500 })]])
})

test("usage：权益里没有 daily_login 或配额不限时，只读窗口按实际显示", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = { data: { account: { availableBalance: 800, frozenBalance: 0 } } }

  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    assert.equal(u.windows.find((w) => w.name === "每日登录"), undefined)
  }, [[/\/account\/points/, () => json(points)], [/\/account\/entitlement/, () => json({ data: { benefits: [{ typeCode: "supabase_count", quota: 1 }] } })]])

  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    assert.equal(u.windows.find((w) => w.name === "每日登录").display, "不限")
  }, [[/\/account\/points/, () => json(points)], [/\/account\/entitlement/, () => json({ data: { benefits: [{ typeCode: "daily_login", quota: -1 }] } })]])
})

test("usage：权益里带今日已发标记时，只在展示上补一句，不做任何领取", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea",
  }
  const points = { data: { account: { availableBalance: 3200, frozenBalance: 0 } } }
  const entitlement = {
    data: {
      dailyLoginGranted: true,
      dailyLoginGrantAmount: 2000,
      benefits: [{ typeCode: "daily_login", typeName: "每日登录赠送积分", quota: 2000, unit: "积分" }],
    },
  }
  await withFetch(async (mock) => {
    const u = await hooks.auth.usage(async () => auth)
    assert.deepEqual(u.windows.find((w) => w.name === "每日登录"), { name: "每日登录", display: "2,000 积分/日 · 今日已到账", aside: true })
    // 只发了两个只读 GET；没有签到/领取类请求
    assert.ok(mock.calls.every((c) => c.init?.method === undefined || c.init.method === "GET"))
    assert.equal(mock.calls.length, 2)
  }, [[/\/account\/points/, () => json(points)], [/\/account\/entitlement/, () => json(entitlement)]])
})

test("usage：api 账号（手填 AK）读不到积分，明确报错", async () => {
  const { hooks } = await plugin(fakeClient())
  await assert.rejects(
    () => hooks.auth.usage(async () => ({ type: "api", key: "meoo_project_service_v1.x" })),
    /项目服务 AK/,
  )
})

// ---- issue #10：WAF 200 HTML / 官方 CLI 指纹 -----------------------------------

test("controlCall：请求指纹对齐官方 CLI（cli 标记 + 0.5.8 版本 + 每请求唯一 Request-Id）", async () => {
  await withFetch(async (mock) => {
    await controlCall("https://meoo.test", "acc-1", "GET", "/open/v1/cli-compat/account/points")
    await controlCall("https://meoo.test", "acc-1", "GET", "/open/v1/cli-compat/account/identity")
    assert.equal(mock.calls.length, 2)
    for (const c of mock.calls) {
      assert.equal(c.init.headers["x-meoo-client"], "cli")
      assert.equal(c.init.headers["x-meoo-cli-version"], "0.5.8")
      assert.match(c.init.headers["x-meoo-request-id"], /^cli_req_[0-9a-f-]{36}$/)
    }
    assert.notEqual(mock.calls[0].init.headers["x-meoo-request-id"], mock.calls[1].init.headers["x-meoo-request-id"])
  }, [[/\/account\//, () => json({ data: {} })]])
})

test("controlCall：HTTP 200 非 JSON（WAF/兜底页）显式报错，带 content-type 与响应片段", async () => {
  const html = "<!DOCTYPE html><html><head><title>meoo</title></head><body>SPA fallback</body></html>"
  await withFetch(async () => {
    await assert.rejects(
      () => controlCall("https://meoo.test", "acc-1", "GET", "/open/v1/cli-compat/account/points"),
      (e) => {
        assert.match(e.message, /非 JSON/)
        assert.match(e.message, /HTTP 200/)
        assert.match(e.message, /text\/html/)
        assert.match(e.message, /SPA fallback/)
        assert.equal(e.status, 200)
        return true
      },
    )
  }, [[/\/account\/points/, () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })]])
})

test("controlCall：200 空响应体维持现状（返回 null，不报错）", async () => {
  await withFetch(async () => {
    const out = await controlCall("https://meoo.test", "acc-1", "GET", "/open/v1/cli-compat/account/points")
    assert.equal(out, null)
  }, [[/\/account\/points/, () => new Response("", { status: 200 })]])
})

test("usage：上游 200 HTML 时把可读原因返回给宿主，不再显示假「0 积分」", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = {
    type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
    expires: Date.now() + 3600_000, username: "Fishundersea", userId: "issue10-u",
  }
  await withFetch(async () => {
    const u = await hooks.auth.usage(async () => auth)
    assert.deepEqual(u.windows, [])
    assert.match(u.error, /非 JSON/)
    assert.equal(u.balance, undefined)
  }, [
    [/\/account\/points/, () => new Response("<html>waf</html>", { status: 200, headers: { "content-type": "text/html" } })],
    [/\/account\/entitlement/, () => json({ data: {} })],
  ])
})

test("usage：登录态过期仍抛出 signIn=expired（宿主据此标记重新登录）", async () => {
  const { hooks } = await plugin(fakeClient())
  const dead = { type: "oauth", apiBase: "https://meoo.test", access: "acc-x", expires: Date.now() - 1000 }
  await assert.rejects(
    () => hooks.auth.usage(async () => dead),
    (e) => e.signIn === "expired",
  )
})

test("fetchGatewayModels：目录与候选探测请求都带已验证可过 WAF 的 UA", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  resetCatalogCache()
  await withFetch(async (mock) => {
    await fetchGatewayModels("ak-1")
    assert.ok(mock.calls.length >= 2)
    for (const c of mock.calls) assert.equal(c.init.headers["user-agent"], "opencode/0.5.0")
  }, [
    [/\/models/, () => json({ models: ["glm-5.2"] })],
    [/\/chat\/completions/, () => json({ error: { message: "unsupported" } }, 400)],
  ])
})

test("manualKeySignIn：网关校验请求也带 UA（WAF 环境下不被 200 HTML 骗过）", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  const m = manualKeySignIn()
  await withFetch(async (mock) => {
    const ok = await m.callback("meoo_project_service_v1.abc")
    assert.equal(ok.type, "success")
    assert.equal(mock.calls[0].init.headers["user-agent"], "opencode/0.5.0")
  }, [[/\/models/, () => json({ models: ["glm-5.2"] })]])
})

// ---- 网页 Cookie 绑定与每日签到（checkin）--------------------------------------

const WEB_COOKIE = "oneday_sid=abc123; login_oneday_ticket=xyz789"
const OAUTH_ACCOUNT = {
  type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1",
  expires: Date.now() + 3600_000, username: "Fishundersea", userId: "u1",
  projectUrlId: "proj-a", serviceAk: "meoo_project_service_v1.cached", serviceAkProjectId: "proj-a",
}
const CHECKIN_AUTH = { type: "oauth", apiBase: "https://meoo.test", access: "acc-1", expires: Date.now() + 3600_000, webCookie: WEB_COOKIE }

function clientWithAccount(account) {
  const saved = []
  return {
    saved,
    auth: {
      async set(arg) {
        saved.push({ id: arg?.path?.id, body: arg?.body })
        return { data: true }
      },
      async get() {
        return { data: account }
      },
    },
  }
}

test("normalizeCookieInput/parseCookiePairs/hasRequiredWebCookies：去前缀换行、缺字段拒绝", () => {
  assert.equal(normalizeCookieInput("Cookie: oneday_sid=a; login_oneday_ticket=b"), "oneday_sid=a; login_oneday_ticket=b")
  assert.equal(normalizeCookieInput("oneday_sid=a\nlogin_oneday_ticket=b"), "oneday_sid=a; login_oneday_ticket=b")
  assert.equal(normalizeCookieInput('"oneday_sid=a; login_oneday_ticket=b"'), "oneday_sid=a; login_oneday_ticket=b")
  assert.deepEqual(Object.fromEntries(parseCookiePairs("oneday_sid=a; login_oneday_ticket=b; lang=zh")), { oneday_sid: "a", login_oneday_ticket: "b", lang: "zh" })
  assert.equal(hasRequiredWebCookies("oneday_sid=a; login_oneday_ticket=b"), true)
  assert.equal(hasRequiredWebCookies("oneday_sid=a"), false)
  assert.equal(hasRequiredWebCookies(""), false)
})

test("verifyWebCookieIdentity：Cookie + Referer + UA 校验并解析 user_id；401 视为过期", async () => {
  await withFetch(async (mock) => {
    const r = await verifyWebCookieIdentity("https://meoo.test", WEB_COOKIE)
    assert.deepEqual(r, { ok: true, userId: "u1", username: "Fishundersea" })
    const call = mock.calls[0]
    assert.equal(call.url, "https://meoo.test/api/v1/user/me")
    assert.equal(call.init.headers.cookie, WEB_COOKIE)
    assert.equal(call.init.headers.referer, "https://meoo.test/")
    assert.match(call.init.headers["user-agent"], /Chrome\//)
    assert.equal(call.init.headers.authorization, undefined)
  }, [[/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u1", username: "Fishundersea" } })]])

  await withFetch(async () => {
    const r = await verifyWebCookieIdentity("https://meoo.test", WEB_COOKIE)
    assert.equal(r.ok, false)
    assert.equal(r.expired, true)
  }, [[/\/api\/v1\/user\/me/, () => json({ errCode: "NEED_LOGIN" }, 401)]])
})

test("bindCookieSignIn：绑定成功保留 OAuth 字段、仅新增 webCookie", async () => {
  await withFetch(async (mock) => {
    const m = bindCookieSignIn({ client: clientWithAccount(OAUTH_ACCOUNT) })
    assert.equal(m.method, "auto")
    const r = await m.callback("Cookie: oneday_sid=abc123; login_oneday_ticket=xyz789")
    assert.equal(r.type, "success", JSON.stringify(r))
    assert.equal(r.access, "acc-1")
    assert.equal(r.refresh, "ref-1")
    assert.equal(r.serviceAk, "meoo_project_service_v1.cached")
    assert.equal(r.projectUrlId, "proj-a")
    assert.equal(r.apiBase, "https://meoo.test")
    assert.equal(r.userId, "u1")
    assert.equal(r.webCookie, WEB_COOKIE)
    assert.equal(mock.calls.length, 1) // 已有 userId，不再取 identity
  }, [[/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u1", username: "Fishundersea" } })]])
})

test("bindCookieSignIn：AK 账号绑定后 Cookie 进 metadata（宿主只存 key+metadata）", async () => {
  const akAccount = { type: "api", key: "meoo_project_service_v1.abc", userId: "u1" }
  await withFetch(async () => {
    const r = await bindCookieSignIn({ client: clientWithAccount(akAccount) }).callback(WEB_COOKIE)
    assert.equal(r.type, "success", JSON.stringify(r))
    assert.equal(r.key, "meoo_project_service_v1.abc")
    assert.equal(r.webCookie, undefined) // 顶层 webCookie 会被宿主丢弃，不能依赖它
    assert.equal(r.metadata?.webCookie, WEB_COOKIE)
    // 模拟 host.js 保存分支：无 refresh 有 key → {type:'api', key, ...metadata}
    const saved = { type: "api", key: r.key, metadata: r.metadata }
    assert.equal(saved.metadata.webCookie, WEB_COOKIE)
  }, [[/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u1" } })]])
})

test("checkin：AK 账号带 metadata.webCookie → 走 Cookie init 签到，不是 ineligible", async () => {
  process.env.MEOO_MAIN_SITE_URL = "https://meoo.test"
  try {
    const { hooks } = await plugin(fakeClient())
    const akWithCookie = { type: "api", key: "meoo_project_service_v1.abc", metadata: { webCookie: WEB_COOKIE } }
    await withFetch(async (mock) => {
      const r = await hooks.auth.checkin(async () => akWithCookie)
      assert.equal(r.outcome, "claimed")
      assert.equal(r.credit, 500)
      const call = mock.calls[0]
      assert.equal(call.url, "https://meoo.test/api/mc/entitlement/init") // AK 无 apiBase → 主站
      assert.equal(call.init.headers.cookie, WEB_COOKIE)
    }, [[/\/api\/mc\/entitlement\/init/, () => json({ data: { dailyLoginGranted: true, dailyLoginGrantAmount: 500 } })]])
  } finally {
    delete process.env.MEOO_MAIN_SITE_URL
  }
})

test("绑定方式入口：prompts 表单 + authorize(inputs) + 无参 callback（宿主契约）", async () => {
  const client = clientWithAccount(OAUTH_ACCOUNT)
  const { hooks } = await plugin(client)
  const method = hooks.auth.methods.find((m) => typeof m.label === "string" && m.label.includes("绑定网页 Cookie"))
  assert.ok(method, "methods 里应有「绑定网页 Cookie」入口")
  assert.equal(method.type, "oauth")
  assert.equal(method.prompts[0].key, "webCookie")
  await withFetch(async () => {
    const session = await method.authorize({ webCookie: WEB_COOKIE })
    assert.equal(session.method, "auto")
    const r = await session.callback() // 宿主对 auto 方式无参调用
    assert.equal(r.type, "success", JSON.stringify(r))
    assert.equal(r.webCookie, WEB_COOKIE)
  }, [[/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u1", username: "Fishundersea" } })]])
})

test("bindCookieSignIn：账号缺 uid 时走 OAuth identity 补齐再匹配", async () => {
  const noUid = { type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1", expires: Date.now() + 3600_000 }
  await withFetch(async (mock) => {
    const r = await bindCookieSignIn({ client: clientWithAccount(noUid) }).callback(WEB_COOKIE)
    assert.equal(r.type, "success", JSON.stringify(r))
    assert.equal(r.userId, "u1")
    assert.equal(r.webCookie, WEB_COOKIE)
    assert.ok(mock.calls.some((c) => c.url.includes("/account/identity")))
  }, [
    [/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u1" } })],
    [/\/account\/identity/, () => json({ data: { user_id: "u1", name: "Fishundersea" } })],
  ])
})

test("bindCookieSignIn：uid 不匹配 / 缺字段 / 无现有账号都返回 failed，不覆盖", async () => {
  await withFetch(async () => {
    const r = await bindCookieSignIn({ client: clientWithAccount(OAUTH_ACCOUNT) }).callback(WEB_COOKIE)
    assert.equal(r.type, "failed")
    assert.match(r.error, /不一致/)
  }, [[/\/api\/v1\/user\/me/, () => json({ data: { user_id: "u9" } })]])

  await withFetch(async (mock) => {
    const r = await bindCookieSignIn({ client: clientWithAccount(OAUTH_ACCOUNT) }).callback("foo=bar")
    assert.equal(r.type, "failed")
    assert.match(r.error, /缺少必要字段/)
    assert.equal(mock.calls.length, 0)
  }, [])

  await withFetch(async () => {
    const r = await bindCookieSignIn({ client: clientWithAccount(undefined) }).callback(WEB_COOKIE)
    assert.equal(r.type, "failed")
    assert.match(r.error, /还没有已登录的 Meoo 账号/)
  }, [])
})

test("checkin：有 Cookie → claimed 500，走 Cookie 会话（无 Bearer/CLI 头），credit 取实际金额", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async (mock) => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 500)
    assert.equal(r.message, "每日登录已到账 500 积分")
    const call = mock.calls[0]
    assert.equal(call.url, "https://meoo.test/api/mc/entitlement/init")
    assert.equal(call.init.headers.cookie, WEB_COOKIE)
    assert.equal(call.init.headers.referer, "https://meoo.test/")
    assert.match(call.init.headers["user-agent"], /Chrome\//)
    assert.equal(call.init.headers.authorization, undefined) // Cookie 绝不换成 Bearer
    assert.equal(call.init.headers["x-meoo-client"], undefined)
    assert.equal(mock.calls.length, 1)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ data: { dailyLoginGranted: true, dailyLoginGrantAmount: 500 } })]])
})

test("checkin：另一档非 500 金额（2000）证明未写死金额", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "claimed")
    assert.equal(r.credit, 2000)
    assert.equal(r.message, "每日登录已到账 2,000 积分")
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ data: { dailyLoginGranted: true, dailyLoginGrantAmount: 2000 } })]])
})

test("checkin：dailyLoginGranted:false + skip=ALREADY_GRANTED_TODAY → done", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, undefined)
    assert.match(r.message, /今日每日登录积分已到账/)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ data: { dailyLoginGranted: false, dailyLoginSkipReason: "ALREADY_GRANTED_TODAY" } })]])
})

test("checkin：dailyLoginGranted:false 且无已到账证据 → failed，不伪报 done", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /今日无新发放，未确认到账/)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ data: { dailyLoginGranted: false } })]])
})

test("checkin：Cookie 失效（401 NEED_LOGIN）→ failed 提示重新绑定，不触发 OAuth 续期", async () => {
  const client = fakeClient()
  const { hooks } = await plugin(client)
  const auth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-stale", expires: Date.now() - 1000, webCookie: WEB_COOKIE }
  await withFetch(async (mock) => {
    const r = await hooks.auth.checkin(async () => auth)
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /已失效/)
    assert.match(r.message, /绑定网页 Cookie/)
    assert.equal(mock.calls.some((c) => c.url.includes("/oauth/token")), false) // 两套凭证独立，不去换 OAuth 票
    assert.equal(mock.calls.length, 1)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ errCode: "NEED_LOGIN" }, 401)]])
})

test("checkin：无 Cookie 时 api 账号与未登录都是零网络", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async (mock) => {
    const api = await hooks.auth.checkin(async () => ({ type: "api", key: "meoo_project_service_v1.k" }))
    assert.equal(api.outcome, "ineligible")
    assert.equal(mock.calls.length, 0)

    const none = await hooks.auth.checkin(async () => undefined)
    assert.equal(none.outcome, "failed")
    assert.match(none.message, /还没有连接 Meoo/)
    assert.equal(mock.calls.length, 0)
  }, [])
})

test("checkin：无 Cookie 的 OAuth 账号按权益/积分判今日已到账 → done，否则 ineligible", async () => {
  const { hooks } = await plugin(fakeClient())
  const oauth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-1", refresh: "ref-1", expires: Date.now() + 3600_000, username: "Fishundersea" }

  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => oauth)
    assert.equal(r.outcome, "done")
    assert.match(r.message, /今日每日登录积分已到账/)
  }, [
    [/\/account\/entitlement/, () => json({ data: { dailyLoginGranted: true } })],
    [/\/account\/points/, () => json({ data: { account: { availableBalance: 1 }, activeGrants: [] } })],
  ])

  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => oauth)
    assert.equal(r.outcome, "ineligible")
    assert.match(r.message, /绑定网页 Cookie/)
  }, [
    [/\/account\/entitlement/, () => json({ data: { benefits: [] } })],
    [/\/account\/points/, () => json({ data: { account: { availableBalance: 1 }, activeGrants: [] } })],
  ])
})

test("checkin：HTTP 200 业务错误（success:false）→ failed 带上游错误", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /签到失败/)
    assert.match(r.message, /今日已签到/)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ success: false, errCode: "E", message: "今日已签到" })]])
})

test("checkin：网络无应答 → 抛出", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    await assert.rejects(() => hooks.auth.checkin(async () => CHECKIN_AUTH), /network down/)
  }, [[/\/api\/mc\/entitlement\/init/, () => {
    throw new TypeError("network down")
  }]])
})

test("checkin：无 Cookie 的 OAuth 登录态已死 → signIn 'expired' 原样抛出", async () => {
  const { hooks } = await plugin(fakeClient())
  const dead = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "", expires: Date.now() - 1000 }
  await withFetch(async (mock) => {
    await assert.rejects(() => hooks.auth.checkin(async () => dead), (e) => e.signIn === "expired")
    assert.equal(mock.calls.length, 0)
  }, [])
})

test("checkin：上游错误文本进入 message 前去除 CR/LF/控制字符并限长", async () => {
  const { hooks } = await plugin(fakeClient())
  await withFetch(async () => {
    const r = await hooks.auth.checkin(async () => CHECKIN_AUTH)
    assert.equal(r.outcome, "failed")
    assert.doesNotMatch(r.message, /[\r\n\t]|[\u0000-\u001f\u007f]/)
    assert.ok(r.message.length <= 200)
  }, [[/\/api\/mc\/entitlement\/init/, () => json({ message: "boom\r\nwith\u0000ctrl\u0007 " + "x".repeat(500) }, 500)]])
})

test("refresh：续期后保留 webCookie 与 userId（Cookie 与身份标识不能随续期丢掉）", async () => {
  const { hooks } = await plugin(fakeClient())
  const auth = { type: "oauth", apiBase: "https://meoo.test", access: "acc-old", refresh: "ref-refresh", expires: Date.now() - 1000, userId: "u1", webCookie: WEB_COOKIE }
  await withFetch(async () => {
    const next = await hooks.auth.refresh(auth)
    assert.equal(next.access, "acc-1")
    assert.equal(next.userId, "u1")
    assert.equal(next.webCookie, WEB_COOKIE)
  }, [[/\/oauth\/token/, () => json(OK_TOKEN)]])
})

// ---- 浏览器 PKCE 登录（loopback 回调全流程，回调用真实 fetch 打本机端口）----------

test("browserSignIn：授权 URL 带齐 PKCE 参数；回调 state 校验；换票后自动解析身份与 AK", async () => {
  process.env.MEOO_GATEWAY_BASE_URL = GATEWAY
  process.env.MEOO_MAIN_SITE_URL = "https://meoo.test"
  const backend = meooBackend({
    identity: { name: "陈同学", user_id: "u1", project_url_id: "proj-a" },
    projects: [{ url_id: "proj-a", name: "默认" }],
    env: { meooProjectApiKey: "meoo_project_service_v1.auto" },
    gatewayModels: [{ id: "glm-5.2" }],
  })
  const prev = globalThis.fetch
  globalThis.fetch = backend
  try {
    const m = await browserSignIn(60_000)
    assert.equal(m.method, "auto")
    const url = new URL(m.url)
    assert.equal(url.origin + url.pathname, "https://meoo.test/oauth/authorize")
    assert.equal(url.searchParams.get("response_type"), "code")
    assert.equal(url.searchParams.get("scope"), "cli.compat")
    assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    const redirect = url.searchParams.get("redirect_uri")
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
    const state = url.searchParams.get("state")

    // 错误 state 被拒（真实 fetch 打 loopback）
    const bad = await prev(`${redirect}?code=x&state=wrong`)
    assert.equal(bad.status, 400)

    // 正确回调：换票 + 身份 + AK 全链路成功
    const good = await prev(`${redirect}?code=the-code&state=${encodeURIComponent(state)}`)
    assert.equal(good.status, 200)
    const result = await m.callback()
    assert.equal(result.type, "success", JSON.stringify(result))
    assert.equal(result.access, "acc-1")
    assert.equal(result.accountId, "陈同学")
    assert.equal(result.serviceAk, "meoo_project_service_v1.auto")
    assert.equal(result.projectUrlId, "proj-a")
    const tokenCall = backend.calls.find((c) => c.url.endsWith("/oauth/token"))
    assert.ok(tokenCall)
    const body = new URLSearchParams(tokenCall.init.body)
    assert.equal(body.get("grant_type"), "authorization_code")
    assert.equal(body.get("redirect_uri"), redirect)
    assert.ok(body.get("code_verifier"))
  } finally {
    globalThis.fetch = prev
    delete process.env.MEOO_MAIN_SITE_URL
  }
})

test("browserSignIn：授权被拒 → failed；回调服务器会收尾", async () => {
  process.env.MEOO_MAIN_SITE_URL = "https://meoo.test"
  const prev = globalThis.fetch
  globalThis.fetch = fakeFetch([])
  try {
    const m = await browserSignIn(60_000)
    const url = new URL(m.url)
    const redirect = url.searchParams.get("redirect_uri")
    await prev(`${redirect}?error=access_denied&state=${encodeURIComponent(url.searchParams.get("state"))}`)
    const result = await m.callback()
    assert.equal(result.type, "failed")
    assert.match(result.error, /授权被取消/)
  } finally {
    globalThis.fetch = prev
    delete process.env.MEOO_MAIN_SITE_URL
  }
})
