import { describe, expect, test } from "bun:test"
import plugin, {
  buildQuery,
  format,
  search,
  type SearchHit,
  type SearchOptions,
  type SearchOutcome,
} from "../src/index"

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

type Call = { url: string; init: any; body: any }

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function dsResult(n: number, overrides: Record<string, any> = {}) {
  return {
    results: Array.from({ length: n }, (_, i) => ({
      title: `标题 ${i + 1}`,
      url: `https://example.com/a/${i + 1}`,
      snippet: `片段 ${i + 1}`,
      summary: `摘要 ${i + 1}`,
      content: `正文 ${i + 1}`,
      site_name: "Example",
      site_icon: "https://example.com/favicon.ico",
      date: "2026-06-01T00:00:00+00:00",
      authority: 3,
      rerank_score: 2.4,
      ...overrides,
    })),
  }
}

function tinyfishResponse(n: number) {
  return jsonResponse({
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            results: Array.from({ length: n }, (_, i) => ({
              title: `备用 ${i + 1}`,
              url: `https://backup.example.com/${i + 1}`,
              snippet: `备用片段 ${i + 1}`,
              site_name: "Backup",
              date: "2026-05-01T00:00:00+00:00",
            })),
          }),
        },
      ],
    },
  })
}

function mockFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl = (async (url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined
    const call = { url: String(url), init, body }
    calls.push(call)
    return handler(call)
  }) as unknown as typeof fetch
  return { impl, calls }
}

const DS = "https://ds.test/search"
const TF = "https://tf.test/mcp"

function opts(extra: Partial<SearchOptions> = {}): SearchOptions {
  return {
    dsUrl: DS,
    tfUrl: TF,
    apiKey: "sk-test",
    tinyfishKey: null,
    timeoutMs: 1_000,
    retry: { attempts: 3, baseDelayMs: 1 },
    ...extra,
  }
}

function outcome(hits: SearchHit[], extra: Partial<SearchOutcome> = {}): SearchOutcome {
  return {
    source: "deepseek",
    hits,
    errors: [],
    query: "q",
    degraded: false,
    emptyDeepseek: false,
    needContent: false,
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// plugin registration
// ---------------------------------------------------------------------------

describe("plugin", () => {
  test("registers a websearch tool with the documented parameters", async () => {
    const added: any[] = []
    const ctx = {
      tool: {
        transform: async (fn: (editor: { add: (tool: any) => void }) => void) => {
          fn({ add: (tool) => added.push(tool) })
        },
      },
    }
    await (plugin as any).setup(ctx)
    expect(plugin.id).toBe("deepseek-web")
    expect(added).toHaveLength(1)
    expect(added[0].name).toBe("websearch")
    const props = Object.keys(added[0].input.properties)
    expect(props).toEqual(
      expect.arrayContaining([
        "query",
        "count",
        "need_content",
        "ori_question",
        "site",
        "exclude_sites",
        "lang",
        "after",
        "before",
        "exclude_terms",
      ]),
    )
    expect(added[0].input.properties.count.maximum).toBe(50)
  })
})

// ---------------------------------------------------------------------------
// buildQuery
// ---------------------------------------------------------------------------

describe("buildQuery", () => {
  test("folds structured filters into the query", () => {
    const r = buildQuery({
      query: "DS V4",
      site: "github.com,hf.co",
      excludeSites: ["example.com"],
      lang: "zh,en",
      after: "2025-01-01",
      before: "2026",
      excludeTerms: "广告,notes",
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.built.query).toBe(
      "DS V4 site:github.com OR site:hf.co -site:example.com lang:zh,en after:2025-01-01 before:2026 -广告 -notes",
    )
    expect(r.built.addedFilters.length).toBe(6)
  })

  test("does not duplicate operators already present in query", () => {
    const r = buildQuery({
      query: "DeepSeek site:github.com lang:zh after:2024",
      site: "huggingface.co",
      lang: "en",
      after: "2025",
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.built.query).toBe("DeepSeek site:github.com lang:zh after:2024")
    expect(r.built.addedFilters).toEqual([])
  })

  test("trims ori_question to 128 chars and keeps it out of the query", () => {
    const r = buildQuery({ query: "x", oriQuestion: "问".repeat(200) })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Array.from(r.built.oriQuestion!).length).toBe(128)
    expect(r.built.query).toBe("x")
  })

  test("rejects empty, over-long and malformed input", () => {
    expect(buildQuery({ query: "   " }).ok).toBe(false)
    expect(buildQuery({ query: "x".repeat(129) }).ok).toBe(false)
    expect(buildQuery({ query: "x", lang: "zhongwen" }).ok).toBe(false)
    expect(buildQuery({ query: "x", after: "2025/01/01" }).ok).toBe(false)
    expect(buildQuery({ query: "x", after: "2025-02-30" }).ok).toBe(false)
    expect(buildQuery({ query: "x", site: "not a host" }).ok).toBe(false)
    expect(buildQuery({ query: "x", localization: "not-an-ip" }).ok).toBe(false)
  })

  test("rejects when filters push the query past 128 chars", () => {
    const r = buildQuery({ query: "x".repeat(120), site: "github.com", lang: "zh" })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain("128")
  })

  test("normalises hosts", () => {
    const r = buildQuery({ query: "x", site: ["https://GitHub.com/foo", "github.com"] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.built.query.startsWith("x site:github.com")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// search: request shape
// ---------------------------------------------------------------------------

describe("search request", () => {
  test("sends count, need_content and ori_question", async () => {
    const { impl, calls } = mockFetch(() => jsonResponse(dsResult(2)))
    const out = await search(
      { query: "DeepSeek", count: 50, needContent: true, oriQuestion: "原问题" },
      opts({ fetchImpl: impl }),
    )
    expect(out.source).toBe("deepseek")
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(DS)
    expect(calls[0].body).toEqual({
      query: "DeepSeek",
      count: 50,
      need_content: true,
      ori_question: "原问题",
    })
    expect(calls[0].init.headers.Authorization).toBe("Bearer sk-test")
  })

  test("clamps count and omits need_content when false", async () => {
    const { impl, calls } = mockFetch(() => jsonResponse(dsResult(1)))
    await search({ query: "x", count: 999 }, opts({ fetchImpl: impl }))
    expect(calls[0].body.count).toBe(50)
    expect(calls[0].body.need_content).toBe(false)
  })

  test("localization comes only from explicit input or env", async () => {
    const prev = process.env.DEEPSEEK_SEARCH_LOCALIZATION
    process.env.DEEPSEEK_SEARCH_LOCALIZATION = "1.2.3.4"
    try {
      const { impl, calls } = mockFetch(() => jsonResponse(dsResult(1)))
      await search({ query: "x" }, opts({ fetchImpl: impl }))
      expect(calls[0].body.localization).toBe("1.2.3.4")
    } finally {
      if (prev === undefined) delete process.env.DEEPSEEK_SEARCH_LOCALIZATION
      else process.env.DEEPSEEK_SEARCH_LOCALIZATION = prev
    }
  })

  test("maps response fields and drops duplicate urls", async () => {
    const payload = {
      results: [
        {
          title: "A",
          url: "https://Example.com/p/",
          snippet: "s",
          summary: "m",
          content: "c",
          site_name: "S",
          site_icon: "i",
          date: "2026-06-01T00:00:00+00:00",
          authority: 4,
          rerank_score: 2.9,
        },
        { title: "A again", url: "https://example.com/p#frag", rerank_score: 2.0 },
      ],
    }
    const { impl } = mockFetch(() => jsonResponse(payload))
    const out = await search({ query: "x", needContent: true }, opts({ fetchImpl: impl }))
    expect(out.hits).toHaveLength(1)
    expect(out.hits[0]).toMatchObject({ title: "A", site: "S", authority: 4, score: 2.9, content: "c" })
  })
})

// ---------------------------------------------------------------------------
// search: retry / fallback
// ---------------------------------------------------------------------------

describe("search retry and fallback", () => {
  test("retries 429 then succeeds", async () => {
    let n = 0
    const { impl, calls } = mockFetch(() => {
      n++
      if (n === 1) return jsonResponse({ error: { message: "rate" } }, 429, { "retry-after": "0" })
      return jsonResponse(dsResult(1))
    })
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(calls.length).toBe(2)
    expect(out.source).toBe("deepseek")
  })

  test("retries 5xx up to the attempt limit, then falls back", async () => {
    const { impl, calls } = mockFetch((call) => (call.url === DS ? jsonResponse({}, 503) : tinyfishResponse(1)))
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(calls.filter((c) => c.url === DS)).toHaveLength(3)
    expect(out.source).toBe("tinyfish")
    expect(out.errors[0]).toContain("503")
  })

  test("does not retry 401 and falls back with a notice", async () => {
    const { impl, calls } = mockFetch((call) => {
      if (call.url === DS) return jsonResponse({ error: { message: "bad key" } }, 401)
      return tinyfishResponse(2)
    })
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(calls.filter((c) => c.url === DS)).toHaveLength(1)
    expect(out.source).toBe("tinyfish")
    expect(out.degraded).toBe(true)
    expect(out.notice).toContain("401")
    expect(format(out)).toContain("TinyFish（降级）")
  })

  test("empty DeepSeek result triggers a labelled supplement search, not a degradation", async () => {
    const { impl } = mockFetch((call) => {
      if (call.url === DS) return jsonResponse({ results: [] })
      return tinyfishResponse(1)
    })
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(out.source).toBe("tinyfish")
    expect(out.notice).toContain("补查")
    expect(out.emptyDeepseek).toBe(true)
    expect(out.degraded).toBe(false)
    const text = format(out)
    expect(text).toContain("TinyFish（补查）")
    expect(text).not.toContain("降级")
  })

  test("both empty is reported as a normal no-match, not a failure", async () => {
    const { impl } = mockFetch((call) => (call.url === DS ? jsonResponse({ results: [] }) : tinyfishResponse(0)))
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(out.source).toBe("none")
    expect(out.notice).toContain("没有匹配结果")
    expect(out.notice).not.toContain("❌")
  })

  test("both failing reports both errors", async () => {
    const { impl } = mockFetch((call) =>
      call.url === DS ? jsonResponse({}, 500) : jsonResponse({ error: { message: "down" } }, 502),
    )
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(out.source).toBe("none")
    expect(out.notice).toContain("两条搜索通道都失败")
    expect(out.errors.join(" ")).toContain("DeepSeek")
    expect(out.errors.join(" ")).toContain("TinyFish")
  })

  test("missing api key degrades instead of throwing", async () => {
    const { impl, calls } = mockFetch(() => tinyfishResponse(1))
    const out = await search({ query: "x" }, opts({ apiKey: null, fetchImpl: impl }))
    expect(out.source).toBe("tinyfish")
    expect(out.errors[0]).toContain("API key")
    expect(calls.every((c) => c.url === TF)).toBe(true)
  })

  test("invalid query never hits the network", async () => {
    const { impl, calls } = mockFetch(() => jsonResponse(dsResult(1)))
    const out = await search({ query: "", lang: "zz" }, opts({ fetchImpl: impl }))
    expect(calls).toHaveLength(0)
    expect(out.notice).toContain("查询无效")
  })

  test("aborting the outer signal stops retries", async () => {
    const controller = new AbortController()
    const { impl, calls } = mockFetch(() => {
      controller.abort()
      return jsonResponse({}, 503)
    })
    const out = await search(
      { query: "x" },
      opts({ fetchImpl: impl, signal: controller.signal, retry: { attempts: 5, baseDelayMs: 1 } }),
    )
    expect(calls.filter((c) => c.url === DS)).toHaveLength(1)
    expect(out.errors[0]).toContain("取消")
  })

  test("402 is not retried and is explained", async () => {
    const { impl, calls } = mockFetch((call) => (call.url === DS ? jsonResponse({}, 402) : tinyfishResponse(1)))
    const out = await search({ query: "x" }, opts({ fetchImpl: impl }))
    expect(calls.filter((c) => c.url === DS)).toHaveLength(1)
    expect(out.errors[0]).toContain("余额不足")
    expect(out.notice).toContain("降级")
  })
})

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------

describe("format", () => {
  test("marks high scores and authority", () => {
    const text = format(
      outcome([
        {
          title: "T",
          url: "https://e.com/1",
          summary: "S",
          site: "E",
          date: "2026-06-01T00:00:00+00:00",
          authority: 4,
          score: 2.26,
        },
        { title: "U", url: "https://e.com/2", authority: 1, score: 0.8 },
      ]),
    )
    expect(text).toContain("优质 1 条")
    expect(text).toContain("2026-06-01")
    expect(text).toContain("权威 4/4（高）")
    expect(text).toContain("★优质")
    expect(text).not.toContain("sk-")
  })

  test("keeps the reported calendar date instead of shifting timezones", () => {
    const text = format(
      outcome([{ title: "T", url: "https://e.com/1", date: "2026-04-24T00:00:00+08:00", score: 2 }]),
    )
    expect(text).toContain("2026-04-24")
  })

  test("annotates low relevance without dropping the hits", () => {
    const text = format(
      outcome([
        { title: "Low1", url: "https://e.com/1", score: 0.41 },
        { title: "Low2", url: "https://e.com/2", score: 0.48 },
      ]),
    )
    expect(text).toContain("相关 0.41（低）")
    expect(text).toContain("结果相关度普遍偏低（最高 0.48）")
    expect(text).toContain("Low1")
    expect(text).toContain("Low2")
  })

  test("skips the low-relevance warning when at least one hit scores well", () => {
    const text = format(
      outcome([
        { title: "Low", url: "https://e.com/1", score: 0.4 },
        { title: "Ok", url: "https://e.com/2", score: 1.9 },
      ]),
    )
    expect(text).toContain("相关 0.40（低）")
    expect(text).not.toContain("相关度普遍偏低")
  })

  test("does not warn when the source reports no scores at all", () => {
    const text = format(outcome([{ title: "T", url: "https://e.com/1" }], { source: "tinyfish", degraded: false }))
    expect(text).not.toContain("相关度普遍偏低")
    expect(text).toContain("TinyFish（补查）")
  })

  test("caps runaway titles", () => {
    const text = format(outcome([{ title: "T".repeat(500), url: "https://e.com/1" }]))
    expect(Array.from(text).length).toBeLessThan(400)
  })

  test("caps per-hit and total content", () => {
    const hits: SearchHit[] = Array.from({ length: 6 }, (_, i) => ({
      title: `T${i}`,
      url: `https://e.com/${i}`,
      content: "正".repeat(5_000),
    }))
    const text = format(outcome(hits, { needContent: true }))
    expect(text).toContain("已截断至 3000 字")
    expect(text).toContain("正文预算已用完")
    expect(Array.from(text).length).toBeLessThan(12_000 + 6_000)
  })

  test("notes when content was requested but none came back", () => {
    const text = format(outcome([{ title: "T", url: "https://e.com/1" }], { needContent: true }))
    expect(text).toContain("接口未返回 content")
  })

  test("renders empty states with the notice preserved", () => {
    expect(format(outcome([], { notice: "⚠️ 降级" }))).toContain("没有找到结果")
    expect(format(outcome([], { notice: "❌ 全失败" }))).toContain("❌ 全失败")
  })
})
