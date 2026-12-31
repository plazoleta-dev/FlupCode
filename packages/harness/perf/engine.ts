/**
 * What the performance bench runs against: a stand-in OpenCode 2 engine holding a lot of data, and the
 * real harness server over an empty home, so nothing of the reader's own is read.
 *
 * The engine answers the routes the app asks for with the shapes 2.3.0 answers, after `LATENCY` ms, and
 * plays a turn on `/api/event` in the order the real one sends it (recorded from the pinned binary).
 * `/__perf` is the bench's side door: the request log, and the turn to play.
 *
 *   bun perf/engine.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const LATENCY = Number(process.env.PERF_LATENCY ?? 15)
const SESSIONS = Number(process.env.PERF_SESSIONS ?? 400)
const TURNS = Number(process.env.PERF_TURNS ?? 120)

const home = mkdtempSync(join(tmpdir(), "flupcode-perf-"))
const projects = Array.from({ length: 12 }, (_, index) => join(home, `project-${String(index).padStart(2, "0")}`))
for (const directory of projects) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "readme.md"), "# demo\n")
}
await Bun.$`git init -q && git add . && git -c user.name=perf -c user.email=perf@localhost commit -qm init`
  .cwd(projects[0]!)
  .quiet()

const started = Date.now() - 7 * 86_400_000
const model = { providerID: "stub", id: "model-0" }
const tokens = { input: 1200, output: 340, reasoning: 20, cache: { read: 800, write: 0 } }

const code = (seed: number) =>
  [
    "```ts",
    `export function handler${seed}(input: Request, options: { retries: number }) {`,
    ...Array.from(
      { length: 14 },
      (_, line) => `  const value${line} = compute(input.url, ${seed * line}) // step ${line} of the pipeline`,
    ),
    "  return { ok: true, value0 }",
    "}",
    "```",
  ].join("\n")
const prose = (seed: number) =>
  `The change in \`src/module-${seed}.ts\` keeps **the contract** and moves the parsing out. It reads the ` +
  `configuration once, then answers from memory; see [the guide](https://example.com/${seed}).\n\n` +
  `- first the input is checked\n- then the cache is read\n- last the result is written, with \`id ${seed}\`\n`

/** One turn as the engine keeps it: a prompt, three tool steps and the answer. */
function turn(session: string, index: number, at: number) {
  const id = (step: number) => `msg_${session.slice(4)}_${String(index).padStart(4, "0")}_${step}`
  const assistant = (step: number, content: unknown[], finish: string) => ({
    id: id(step),
    type: "assistant",
    agent: "build",
    model,
    time: { created: at + step * 1000, completed: at + step * 1000 + 900 },
    content,
    finish,
    cost: 0.01,
    tokens,
  })
  const tool = (step: number, name: string, input: unknown, output: string) => ({
    type: "tool",
    id: `call_${index}_${step}_${name}`,
    name,
    time: { created: at, ran: at, completed: at + 500 },
    state: { status: "completed", input, content: [{ type: "text", text: output }] },
  })
  return [
    { id: id(0), type: "user", text: `Prompt ${index} of ${session}: ${prose(index)}`, time: { created: at } },
    assistant(
      1,
      [
        { type: "reasoning", text: prose(index), time: { created: at, completed: at + 1 } },
        { type: "text", text: `I will look at the module first (${index}).` },
        tool(1, "read", { filePath: `/work/src/module-${index}.ts` }, code(index).repeat(4)),
        tool(1, "grep", { pattern: "handler" }, "src/a.ts:12\n".repeat(40)),
      ],
      "tool-calls",
    ),
    assistant(
      2,
      [tool(2, "edit", { filePath: `/work/src/module-${index}.ts`, oldString: code(index), newString: code(index + 1) }, "ok")],
      "tool-calls",
    ),
    assistant(3, [tool(3, "shell", { command: "bun test" }, "pass\n".repeat(80))], "tool-calls"),
    assistant(4, [{ type: "text", text: `${prose(index)}\n${code(index)}\n${prose(index + 1)}` }], "stop"),
  ]
}

const sessions = Array.from({ length: SESSIONS }, (_, index) => ({
  id: `ses_${String(index).padStart(4, "0")}`,
  projectID: `p${index % projects.length}`,
  agent: "build",
  model,
  title: `Session ${index}: refactor the module`,
  cost: 0.4,
  tokens,
  time: { created: started - index * 60_000, updated: started - index * 60_000 },
  location: { directory: projects[index % projects.length]! },
}))
const transcripts = new Map<string, Array<Record<string, unknown>>>()
/** Session 0 is the long one, 1 is middling, the rest are short. */
const transcript = (id: string) => {
  const known = transcripts.get(id)
  if (known) return known
  const index = Number(id.slice(4))
  const count = index === 0 ? TURNS : index === 1 ? 30 : 6
  const list = Array.from({ length: count }, (_, at) => turn(id, at, started + at * 60_000)).flat()
  transcripts.set(id, list)
  return list
}

const models = Array.from({ length: 160 }, (_, index) => ({
  id: `model-${index}`,
  modelID: `model-${index}`,
  providerID: index < 80 ? "stub" : "other",
  name: `Model ${index}`,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: started },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 200_000, output: 8_000 },
}))
const providers = ["stub", "other"].map((id) => ({ id, name: id, activation: "enabled", package: "x" }))
const agents = ["build", "plan"].map((id) => ({
  id,
  name: id,
  mode: "primary",
  hidden: false,
  request: { settings: {}, headers: {}, body: {} },
  permissions: [],
}))

const log: Array<{ at: number; method: string; path: string; bytes: number }> = []
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
const active = new Set<string>()
const encoder = new TextEncoder()
let sequence = 0
const emit = (type: string, data: object) => {
  const event = { id: `evt_${String(sequence++).padStart(8, "0")}`, created: Date.now(), type, data }
  const frame = encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
  for (const stream of streams) stream.enqueue(frame)
}

/** A turn as it streams: `steps` tool steps, then an answer of `deltas` slices, `rate` a second. */
async function play(input: { sessionID: string; steps: number; deltas: number; rate: number }) {
  const { sessionID } = input
  const list = transcript(sessionID)
  const run = Date.now()
  const base = { sessionID }
  const slices = (text: string) => text.match(/[\s\S]{1,7}/g) ?? []
  const stream = async (assistantMessageID: string, kind: "text" | "reasoning", text: string[]) => {
    emit(`session.${kind}.started`, { ...base, assistantMessageID, ordinal: 0 })
    const from = performance.now()
    for (const [index, delta] of text.entries()) {
      const due = from + (index * 1000) / input.rate
      if (due > performance.now()) await Bun.sleep(due - performance.now())
      emit(`session.${kind}.delta`, { ...base, assistantMessageID, ordinal: 0, delta })
    }
    emit(`session.${kind}.ended`, { ...base, assistantMessageID, ordinal: 0, text: text.join("") })
  }
  active.add(sessionID)
  emit("session.execution.started", base)
  for (let step = 0; step <= input.steps; step++) {
    const assistantMessageID = `msg_z${run}_${String(step).padStart(3, "0")}`
    const last = step === input.steps
    const at = { ...base, assistantMessageID }
    emit("session.step.started", { ...at, agent: "build", model, started: Date.now() })
    emit("session.step.first-token", at)
    const content: unknown[] = []
    if (last) {
      const text = slices(
        Array.from({ length: Math.ceil(input.deltas / 120) }, (_, index) => `${prose(index)}\n${code(index)}\n`).join("\n"),
      ).slice(0, input.deltas)
      await stream(assistantMessageID, "text", text)
      content.push({ type: "text", text: text.join("") })
    } else {
      await stream(assistantMessageID, "text", slices(`Step ${step}: looking at the next module now.`))
      content.push({ type: "text", text: `Step ${step}: looking at the next module now.` })
      const id = `call_z${step}`
      const call = { filePath: `/work/src/live-${step}.ts` }
      const output = [{ type: "text", text: code(step).repeat(3) }]
      emit("session.tool.input.started", { ...at, id, name: "read" })
      emit("session.tool.input.ended", { ...at, id, text: JSON.stringify(call) })
      emit("session.tool.called", { ...at, id, input: call })
      await Bun.sleep(150)
      emit("session.tool.success", { ...at, id, content: output })
      content.push({ type: "tool", id, name: "read", time: { created: run }, state: { status: "completed", input: call, content: output } })
    }
    emit("session.step.streamed", at)
    emit("session.step.ended", { ...at, finish: last ? "stop" : "tool-calls", cost: 0.01, tokens })
    emit("session.usage.updated", { ...base, cost: 0.02, tokens })
    list.push({
      id: assistantMessageID,
      type: "assistant",
      agent: "build",
      model,
      time: { created: run + step, completed: Date.now() },
      content,
      finish: last ? "stop" : "tool-calls",
      cost: 0.01,
      tokens,
    })
  }
  active.delete(sessionID)
  emit("session.execution.succeeded", base)
}

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "*",
  "access-control-max-age": "600",
  "timing-allow-origin": "*",
}

function answer(url: URL): unknown {
  const path = url.pathname
  const located = (data: unknown) => ({ location: { directory: projects[0] }, data })
  if (path === "/api/info") return { version: "2.3.0", pid: 1, urls: [], paths: { tmp: join(home, "chats") } }
  if (path === "/api/location") return { directory: projects[0], project: { id: "p0", directory: projects[0] } }
  if (path === "/api/session/active") return { data: Object.fromEntries([...active].map((id) => [id, true])) }
  if (path === "/api/session/stats") return { sessions: SESSIONS, activeDays: 9, streak: 3, activity: [] }
  if (path === "/api/session") {
    if (url.searchParams.has("parentID")) return { data: [], cursor: {} }
    const from = Number(url.searchParams.get("cursor") ?? 0)
    const limit = Number(url.searchParams.get("limit") ?? 50)
    const next = from + limit < sessions.length ? String(from + limit) : null
    return { data: sessions.slice(from, from + limit), cursor: { next } }
  }
  const inside = path.match(/^\/api\/session\/([^/]+)\/([^/]+)/)
  if (inside?.[2] === "message") {
    const list = [...transcript(inside[1]!)].reverse()
    const from = Number(url.searchParams.get("cursor") ?? 0)
    const limit = Number(url.searchParams.get("limit") ?? 50)
    return { data: list.slice(from, from + limit), cursor: { next: from + limit < list.length ? String(from + limit) : null } }
  }
  if (inside) return []
  const single = path.match(/^\/api\/session\/([^/]+)$/)
  if (single) return { data: sessions.find((session) => session.id === single[1]) }
  if (path === "/api/model/default") return located(models[0])
  if (path === "/api/model") return located(models)
  if (path === "/api/provider") return located(providers)
  if (path === "/api/agent") return located(agents)
  if (path === "/api/vcs") return located({ branch: { current: "main", default: "main" } })
  if (path === "/api/experimental/migration/v1") return { status: "completed" }
  if (path === "/api/mcp/resource") return located({ resources: [], templates: [] })
  if (path.startsWith("/api/")) return located([])
  return undefined
}

const engine = Bun.serve({
  port: 4191,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
    if (url.pathname === "/__perf/log") {
      const entries = [...log]
      if (request.method === "DELETE") log.length = 0
      return Response.json(entries)
    }
    if (url.pathname === "/__perf/play") {
      await play((await request.json()) as Parameters<typeof play>[0])
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/__perf") return Response.json({ projects })
    if (url.pathname === "/api/event") {
      let own: ReadableStreamDefaultController<Uint8Array> | undefined
      const beat = setInterval(() => own?.enqueue(encoder.encode(": beat\n\n")), 15_000)
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          own = controller
          streams.add(controller)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "evt_c", type: "server.connected", data: {} })}\n\n`))
        },
        cancel: () => {
          clearInterval(beat)
          if (own) streams.delete(own)
        },
      })
      return new Response(body, { headers: { ...cors, "content-type": "text/event-stream" } })
    }
    const value = answer(url)
    const text = JSON.stringify(value ?? {})
    // The harness server asks the engine too (its usage ledger): only what the page asked for counts.
    if (request.headers.has("origin"))
      log.push({ at: Date.now(), method: request.method, path: url.pathname + url.search, bytes: text.length })
    await Bun.sleep(LATENCY)
    return new Response(text, {
      status: value === undefined ? 404 : 200,
      headers: { ...cors, "content-type": "application/json" },
    })
  },
})

process.env.HOME = home
process.env.XDG_CONFIG_HOME = join(home, ".config")
process.env.XDG_DATA_HOME = join(home, ".local/share")
process.env.FLUPCODE_BROWSER_DISABLED = "1"
const { createHarnessServer } = await import("../../harness-server/src/index")
const harness = createHarnessServer({
  port: 4192,
  databasePath: join(home, "harness.sqlite"),
  engineURL: engine.url.origin,
})

const stop = async () => {
  engine.stop(true)
  // The usage ledger may be mid-read; the database is thrown away with the folder.
  await Promise.race([harness.stop(), Bun.sleep(500)]).catch(() => undefined)
  // `home` was made by this process, under the system's temporary folder.
  await Bun.$`rm -r ${home}`.quiet().nothrow()
  process.exit(0)
}
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
console.log(`perf engine on ${engine.url}, harness server on ${harness.server.url}`)
