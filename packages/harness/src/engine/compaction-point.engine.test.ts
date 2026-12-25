import { afterAll, describe, expect, test } from "bun:test"
import { CONTRACT_LINE, startEngine } from "@flupcode/engine-contract/engine"
import { recordEvents } from "@flupcode/engine-contract/events"
import { startModel } from "@flupcode/engine-contract/model"
import type { ModelInfo } from "../engine-types"
import { compactionAt, type CompactionConfig } from "../metrics"

/**
 * The meter's compaction point against the real engine: a session just under it goes on, and one just
 * over it is compacted. It copies a rule the engine does not publish, so a pin bump has to check it.
 */
const run = CONTRACT_LINE === "v2"
const model = startModel()
afterAll(() => model.stop())

const LIMITS = {
  small: { context: 32_768, output: 8_192 },
  large: { context: 200_000, output: 64_000 },
  input: { context: 200_000, input: 100_000, output: 8_000 },
}
// The engine adds its own estimate of the new prompt to what the last step measured.
const MARGIN = 500

describe.skipIf(!run)("the compaction point on OpenCode 2", () => {
  test.each<[string, CompactionConfig | undefined]>([
    ["by default", undefined],
    ["with 1.x's reserved", { reserved: 6_000 }],
    ["with a share as buffer", { buffer: "20%" }],
  ])("%s", async (_, compaction) => {
    const engine = await startEngine({
      modelUrl: model.url,
      env: { OPENCODE_DISABLE_AUTOCOMPACT: undefined },
      config: {
        ...(compaction ? { compaction } : {}),
        provider: {
          stub: {
            npm: "@ai-sdk/openai-compatible",
            name: "Stub",
            options: { apiKey: "stub", baseURL: model.url },
            models: Object.fromEntries(Object.entries(LIMITS).map(([id, limit]) => [id, { name: id, limit }])),
          },
        },
        model: "stub/small",
      },
    })
    const stream = recordEvents(`${engine.url}/api/event`, engine.authorization)
    await stream.opened
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${engine.url}${path}`, {
        method: "POST",
        headers: { authorization: engine.authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      expect(response.ok).toBe(true)
      return response.json().catch(() => undefined) as Promise<{ data: { id: string } }>
    }
    /** Whether the engine compacts a session whose last step measured `prompt` tokens. */
    const compacts = async (id: string, prompt: number) => {
      const sessionID = (await post("/api/session", { model: { providerID: "stub", id } })).data.id
      const ended = (count: number) => {
        const seen = new Set<unknown>()
        return stream.until((event) => {
          if (event.data.sessionID !== sessionID || !/^session\.execution\.(succeeded|failed)$/.test(event.type)) return false
          seen.add(event)
          return seen.size === count
        })
      }
      model.reset()
      model.push({ type: "text", text: "One", prompt })
      await post(`/api/session/${sessionID}/prompt`, { text: "one" })
      await ended(1)
      await post(`/api/session/${sessionID}/prompt`, { text: "two" })
      await ended(2)
      return stream.events.some(
        (event) => event.type === "session.compaction.started" && event.data.sessionID === sessionID,
      )
    }
    try {
      for (const [id, limit] of Object.entries(LIMITS)) {
        const at = compactionAt({ limit } as unknown as ModelInfo, compaction)!
        expect([id, "under", await compacts(id, at - MARGIN)]).toEqual([id, "under", false])
        expect([id, "over", await compacts(id, at)]).toEqual([id, "over", true])
      }
    } finally {
      await engine.stop()
    }
  }, 60_000)
})
