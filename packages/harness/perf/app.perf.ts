import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs"
import { test, type CDPSession, type Page } from "@playwright/test"

const ENGINE = "http://127.0.0.1:4191"
const HARNESS = "http://127.0.0.1:4192"
const CPU = Number(process.env.PERF_CPU ?? 4)
const LONG = "ses_0000"
const MIDDLE = "ses_0001"
const SHORT = "ses_0002"

type Entry = { path: string; bytes: number }

const FILE = `test-results/perf/${process.env.PERF_LABEL ?? "latest"}.json`
/** Kept in a file, as a failed measure restarts the worker; one run of a label adds to the last. */
function record(name: string, values: Record<string, number>) {
  const rounded = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Math.round(value * 10) / 10]))
  console.log(`\n${name}\n${JSON.stringify(rounded, null, 2)}`)
  mkdirSync("test-results/perf", { recursive: true })
  const all = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as object) : {}
  writeFileSync(FILE, JSON.stringify({ ...all, [name]: rounded }, null, 2))
}

/** Opens the app on a session, with the CPU slowed and every long task and frame gap recorded. */
async function open(page: Page, session: string | undefined, storage: Record<string, unknown> = {}) {
  const values = {
    "flupcode.onboarded": true,
    "flupcode.serverUrl": ENGINE,
    "flupcode.harnessServerUrl": HARNESS,
    "flupcode.locale": "en",
    // The suggestion for the next prompt is a model's: nothing here answers it.
    "flupcode.replySuggestions": false,
    ...(session ? { "flupcode.selectedSession": session } : {}),
    ...storage,
  }
  await page.addInitScript((entries) => {
    if (sessionStorage.getItem("perf")) return
    sessionStorage.setItem("perf", "1")
    Object.entries(entries).forEach(([key, value]) => localStorage.setItem(key, JSON.stringify(value)))
  }, values)
  await page.addInitScript(() => {
    const state = { long: [] as number[], frames: [] as number[], recording: false, last: 0 }
    ;(window as unknown as { perf: typeof state }).perf = state
    new PerformanceObserver((list) => list.getEntries().forEach((entry) => state.long.push(entry.duration))).observe({
      type: "longtask",
      buffered: true,
    })
    const tick = (now: number) => {
      if (state.recording && state.last) state.frames.push(now - state.last)
      state.last = now
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const cdp = await page.context().newCDPSession(page)
  // The thread's own CPU time, not the clock's: other work on the machine does not count.
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" })
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU })
  await requests(true)
  await page.goto("/")
  return cdp
}

async function requests(clear = false): Promise<Entry[]> {
  return (await (await fetch(`${ENGINE}/__perf/log`, { method: clear ? "DELETE" : "GET" })).json()) as Entry[]
}

/** What the page's main thread did while `work` ran. */
async function during(page: Page, cdp: CDPSession, work: () => Promise<unknown>) {
  const metrics = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics")
    return Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]))
  }
  await page.evaluate(() => {
    const state = (window as any).perf
    Object.assign(state, { long: [], frames: [], recording: true, last: 0 })
  })
  if (process.env.PERF_PROFILE) {
    await cdp.send("Profiler.enable")
    await cdp.send("Profiler.start")
  }
  if (process.env.PERF_TRACE) await page.context().browser()!.startTracing(page)
  const before = await metrics()
  const from = Date.now()
  await work()
  const after = await metrics()
  if (process.env.PERF_TRACE) {
    mkdirSync("test-results/perf", { recursive: true })
    writeFileSync(`${FILE.replace(/\.json$/, "")}-${from}.trace`, await page.context().browser()!.stopTracing())
  }
  if (process.env.PERF_PROFILE) {
    mkdirSync("test-results/perf", { recursive: true })
    const { profile } = await cdp.send("Profiler.stop")
    writeFileSync(`${FILE.replace(/\.json$/, "")}-${from}.cpuprofile`, JSON.stringify(profile))
  }
  const seen = await page.evaluate(() => {
    const state = (window as any).perf
    state.recording = false
    return { long: state.long as number[], frames: state.frames as number[] }
  })
  const frames = [...seen.frames].sort((a, b) => a - b)
  const spent = (name: string) => (after[name]! - before[name]!) * 1000
  return {
    wall: Date.now() - from,
    main: spent("TaskDuration"),
    script: spent("ScriptDuration"),
    style: spent("RecalcStyleDuration"),
    layout: spent("LayoutDuration"),
    layouts: after.LayoutCount! - before.LayoutCount!,
    longTasks: seen.long.length,
    longest: Math.max(0, ...seen.long),
    blocked: seen.long.reduce((sum, value) => sum + value - 50, 0),
    frameP95: frames[Math.floor(frames.length * 0.95)] ?? 0,
    frameMax: frames.at(-1) ?? 0,
    dropped: frames.filter((value) => value > 34).length,
  }
}

const settled = (page: Page, ms = 1500) => page.waitForTimeout(ms)
const row = (page: Page, id: string) => page.locator(`[data-session-id="${id}"] .fc-session-main`).first()
/** The last answer of a session, drawn with its code block: nothing of the previous session is left. */
const drawn = (page: Page, session: string) =>
  page.waitForFunction((id) => {
    const messages = document.querySelectorAll<HTMLElement>(`.fc-transcript [data-message-id^="msg_${id}_"]`)
    return !!messages[messages.length - 1]?.querySelector("pre code")
  }, session.slice(4), { polling: "raf" })

for (const [name, session] of [["start: home", undefined], ["start: long session", LONG]] as const)
  test(name, async ({ page }) => {
    const cdp = await open(page, session)
    await page.waitForSelector(".fc-new")
    const shell = await page.evaluate(() => performance.now())
    await page.waitForSelector(".fc-project-row")
    const list = await page.evaluate(() => performance.now())
    if (session) await drawn(page, session)
    const ready = await page.evaluate(() => performance.now())
    await settled(page, 4000)
    const log = await requests()
    const counts = Map.groupBy(log, (entry) => entry.path)
    const metrics = Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]),
    )
    const page$ = await page.evaluate(() => ({
      long: (window as any).perf.long as number[],
      paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
    }))
    console.log([...counts].filter(([, list]) => list.length > 1).map(([path, list]) => `  ${list.length}× ${path}`).join("\n"))
    record(name, {
      firstPaint: page$.paint,
      shell,
      sessionList: list,
      ready,
      script: metrics.ScriptDuration! * 1000,
      longTasks: page$.long.length,
      blocked: page$.long.reduce((sum, value) => sum + value - 50, 0),
      requests: log.length,
      repeated: log.length - counts.size,
      kB: log.reduce((sum, entry) => sum + entry.bytes, 0) / 1000,
    })
  })

test("switch sessions", async ({ page }) => {
  const cdp = await open(page, SHORT, { "flupcode.expandedProjects": {} })
  await drawn(page, SHORT)
  await page.waitForSelector(".fc-project-row")
  // Every project open, so the rows are there to click.
  for (const toggle of (await page.locator(".fc-project-toggle").all()).slice(0, 3))
    if ((await toggle.locator("xpath=../..").locator("[data-session-id]").count()) === 0) await toggle.click()
  await settled(page)
  const go = async (name: string, id: string) => {
    await requests(true)
    const from = Date.now()
    let shown = 0
    const spent = await during(page, cdp, async () => {
      await row(page, id).click()
      await drawn(page, id)
      shown = Date.now() - from
      await settled(page, 1000)
    })
    const log = await requests()
    record(name, { shown, ...spent, wall: 0, requests: log.length, kB: log.reduce((sum, entry) => sum + entry.bytes, 0) / 1000 })
  }
  await go("switch: to the long session", LONG)
  await go("switch: to a middling session", MIDDLE)
  await go("switch: back to the long session", LONG)
  await go("switch: back to a short session", SHORT)
})

test("type in the prompt", async ({ page }) => {
  const cdp = await open(page, LONG)
  await drawn(page, LONG)
  await settled(page)
  const input = page.locator("textarea").first()
  await input.click()
  await page.evaluate(() => {
    const keys: number[] = []
    ;(window as any).keys = keys
    new PerformanceObserver((list) =>
      list.getEntries().forEach((entry) => entry.name === "keydown" && keys.push(entry.duration)),
    ).observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit)
  })
  const text = "please look at the module and tell me what changed in it"
  const spent = await during(page, cdp, () => input.pressSequentially(text, { delay: 60 }))
  const keys = ((await page.evaluate(() => (window as any).keys)) as number[]).sort((a, b) => a - b)
  record("type", { ...spent, wall: 0, perKey: spent.main / text.length, keyP95: keys[Math.floor(keys.length * 0.95)] ?? 0 })
})

for (const [name, session] of [["stream: long session", LONG], ["stream: short session", SHORT]] as const)
  test(name, async ({ page }) => {
    const cdp = await open(page, session)
    await drawn(page, session)
    await settled(page)
    await requests(true)
    const spent = await during(page, cdp, async () => {
      await fetch(`${ENGINE}/__perf/play`, {
        method: "POST",
        body: JSON.stringify({ sessionID: session, steps: 6, deltas: 700, rate: 60 }),
      })
      await settled(page)
    })
    const log = await requests()
    record(name, {
      ...spent,
      busy: (spent.main / spent.wall) * 100,
      requests: log.length,
      lists: log.filter((entry) => entry.path.startsWith("/api/session?") && !entry.path.includes("parentID")).length,
      kB: log.reduce((sum, entry) => sum + entry.bytes, 0) / 1000,
    })
  })

test("scroll the long session", async ({ page }) => {
  const cdp = await open(page, LONG)
  await drawn(page, LONG)
  await settled(page)
  await page.locator(".fc-transcript").hover()
  const spent = await during(page, cdp, async () => {
    for (let step = 0; step < 60; step++) {
      await page.mouse.wheel(0, step < 40 ? -500 : 700)
      await page.waitForTimeout(30)
    }
  })
  record("scroll", spent)
})

test("idle and memory", async ({ page }) => {
  const cdp = await open(page, SHORT)
  await drawn(page, SHORT)
  await settled(page, 3000)
  const idle = await during(page, cdp, () => page.waitForTimeout(8000))
  const memory = async () => {
    await cdp.send("HeapProfiler.collectGarbage")
    const metrics = Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]),
    )
    return { heap: metrics.JSHeapUsedSize! / 1e6, nodes: metrics.Nodes!, listeners: metrics.JSEventListeners! }
  }
  const rows = await page.locator("[data-session-id]").evaluateAll((list) =>
    list.map((element) => (element as HTMLElement).dataset.sessionId!),
  )
  const visit = async (from: number, count: number) => {
    for (const id of rows.slice(from, from + count)) {
      await row(page, id).click()
      await drawn(page, id)
    }
    await row(page, SHORT).click()
    await drawn(page, SHORT)
    await settled(page)
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 })
  await visit(3, 5)
  const first = await memory()
  await visit(8, 20)
  const last = await memory()
  record("idle", { main: idle.main, script: idle.script, layouts: idle.layouts })
  record("memory: 20 more sessions", {
    heapBefore: first.heap,
    heapAfter: last.heap,
    nodesBefore: first.nodes,
    nodesAfter: last.nodes,
    listenersBefore: first.listeners,
    listenersAfter: last.listeners,
  })
})
