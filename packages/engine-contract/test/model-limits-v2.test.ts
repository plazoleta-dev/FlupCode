import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { CONTRACT_LINE, startEngine, type Engine } from "../src/engine"

/**
 * The window the engine gives a custom model that does not name one. The provider form warns about it:
 * a session is compacted by this figure, so a smaller model fills up and is cut off before that.
 */
const run = CONTRACT_LINE === "v2"
let engine: Engine

beforeAll(async () => {
  if (!run) return
  engine = await startEngine({
    modelUrl: "http://127.0.0.1:1/v1",
    config: {
      provider: {
        local: {
          npm: "@ai-sdk/openai-compatible",
          name: "Local",
          options: { baseURL: "http://127.0.0.1:1/v1" },
          models: { unknown: { name: "Unknown" }, window: { name: "Window", limit: { context: 32_768 } } },
        },
      },
    },
  })
})

afterAll(() => engine?.stop())

describe.skipIf(!run)("a custom model's limits", () => {
  test("a model without a limit is taken for a 200k one, and a context alone is enough", async () => {
    // A location's catalog can still be loading on the first read.
    const read = async (tries: number): Promise<Record<string, number>> => {
      const response = await fetch(`${engine.url}/api/model`, { headers: { authorization: engine.authorization } })
      const body = (await response.json()) as {
        data: Array<{ id: string; providerID: string; limit: { context: number } }>
      }
      const local = body.data.filter((model) => model.providerID === "local")
      if (local.length === 0 && tries > 0) return Bun.sleep(250).then(() => read(tries - 1))
      return Object.fromEntries(local.map((model) => [model.id, model.limit.context]))
    }
    expect(await read(40)).toEqual({ unknown: 200_000, window: 32_768 })
  })
})
