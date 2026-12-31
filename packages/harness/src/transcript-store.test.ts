import { describe, expect, test } from "bun:test"
import { createComputed, createRoot } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { applyTranscriptChange, applyDelta } from "./transcript"
import type { SessionMessageInfo } from "./engine-types"
import { createV2Transcript } from "./engine/v2-events"

const transcript = (count: number): SessionMessageInfo[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `msg_${index}`,
    sessionID: "s",
    type: "assistant",
    time: { created: index },
    content: [{ id: `part_${index}`, type: "text", text: "start" }],
  })) as unknown as SessionMessageInfo[]

const delta = (index: number, text: string) => ({
  apply: (current: SessionMessageInfo[]) =>
    applyDelta(current, { messageID: `msg_${index}`, partID: `part_${index}`, delta: text }),
  delta: { messageID: `msg_${index}`, partID: `part_${index}`, text },
})

const textOf = (message: SessionMessageInfo | undefined) =>
  (message as unknown as { content?: Array<{ text?: string }> })?.content?.[0]?.text

describe("applyTranscriptChange", () => {
  test("a delta lands on its own part", () => {
    const [store, setStore] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(3) })
    applyTranscriptChange(setStore, delta(1, "-more"))
    expect(textOf(store.data[1])).toBe("start-more")
    expect(textOf(store.data[0])).toBe("start")
    expect(textOf(store.data[2])).toBe("start")
  })

  test("deltas accumulate in order", () => {
    const [store, setStore] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(2) })
    for (const piece of [" one", " two", " three"]) applyTranscriptChange(setStore, delta(0, piece))
    expect(textOf(store.data[0])).toBe("start one two three")
  })

  // Both paths give the same answer; the store path gets there without replacing a single message
  // object, so nothing that reads one renders again for a character it does not show. The rebuild
  // only replaces the message it changes — measured, it is not the transcript-wide churn it looks
  // like — which is why this is worth a little, not a lot: 1500 deltas over a 300-message session
  // blocked the main thread for 70ms before and 0ms after.
  test("a delta lands without replacing any message object", () => {
    const change = delta(150, "!")

    const [cheap, setCheap] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(200) })
    const before = unwrap(cheap).data.slice()
    applyTranscriptChange(setCheap, change)
    const replaced = unwrap(cheap).data.filter((message, index) => message !== before[index]).length

    const [rebuilt, setRebuilt] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(200) })
    setRebuilt("data", (current) => change.apply(current))

    expect(textOf(cheap.data[150])).toBe("start!")
    expect(textOf(rebuilt.data[150])).toBe("start!")
    expect(replaced).toBe(0)
  })

  test("a changed message is merged into the one it replaces, and the rest are not touched", () => {
    const [store, setStore] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(200) })
    const before = store.data.slice()
    const changed = {
      ...transcript(200)[199]!,
      content: [
        { id: "part_199", type: "text", text: "start and end" },
        { id: "tool", type: "tool", name: "read" },
      ],
    } as unknown as SessionMessageInfo
    const added = { ...transcript(1)[0]!, id: "msg_new" }
    const reads = { other: 0 }
    const dispose = createRoot((dispose) => {
      createComputed(() => {
        reads.other++
        return textOf(store.data[10])
      })
      return dispose
    })
    applyTranscriptChange(setStore, {
      upserts: () => [changed, added],
      apply: () => {
        throw new Error("the list was rebuilt")
      },
    })
    dispose()
    expect(store.data.length).toBe(201)
    expect(store.data[200]!.id).toBe("msg_new")
    expect(textOf(store.data[199])).toBe("start and end")
    expect((store.data[199] as unknown as { content: unknown[] }).content.length).toBe(2)
    // The same objects, so a row drawn from one stays mounted, and nothing about the others woke up.
    expect(before.every((message, index) => message === store.data[index])).toBe(true)
    expect(reads.other).toBe(1)
  })

  test("a message joins an empty transcript", () => {
    const [store, setStore] = createStore<{ data: SessionMessageInfo[] }>({ data: [] })
    applyTranscriptChange(setStore, { upserts: () => transcript(1), apply: (current) => current })
    expect(store.data.map((message) => message.id)).toEqual(["msg_0"])
  })

  test("a removal still goes through the rebuild", () => {
    const [store, setStore] = createStore<{ data: SessionMessageInfo[] }>({ data: transcript(2) })
    applyTranscriptChange(setStore, { apply: (current) => current.filter((message) => message.id !== "msg_0") })
    expect(store.data.map((message) => message.id)).toEqual(["msg_1"])
  })
})

test("the first token of a step is the transcript's own event, not news of the session list", () => {
  // Left unrecognised it fell through to the lifecycle events, and every step read the list again.
  const transcript = createV2Transcript()
  const seen = ["session.step.first-token", "session.step.streamed", "session.usage.updated"].map((type) =>
    transcript.reduce({ type, data: { sessionID: "ses_1" } } as Parameters<typeof transcript.reduce>[0]),
  )
  expect(seen).toEqual(seen.map(() => ({ sessionID: "ses_1", chars: 0 })))
})
