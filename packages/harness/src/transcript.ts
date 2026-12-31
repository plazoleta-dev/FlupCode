import { batch } from "solid-js"
import { reconcile } from "solid-js/store"
import type { SessionMessageInfo } from "./engine-types"

/**
 * Changes to the transcript the app renders, applied as the engine streams them (V2-21) instead of
 * reading the whole history again.
 */

/**
 * A slice of text for a part that is still streaming. The engine sends deltas for a part it has
 * already announced, but a dropped frame or a reconnection can leave a delta with nothing to append
 * to, so an unknown part is ignored rather than invented: the next full part update carries the
 * whole text anyway.
 */
export function applyDelta(data: SessionMessageInfo[], input: { messageID?: string; partID?: string; delta?: string }) {
  if (!input.messageID || !input.partID || !input.delta) return data
  return data.map((message) => {
    if (message.id !== input.messageID || message.type !== "assistant") return message
    const content = (message as { content?: Array<{ id?: string; type?: string; text?: string }> }).content ?? []
    const index = content.findIndex((item) => item.id === input.partID)
    if (index === -1) return message
    const part = content[index]!
    if (part.type !== "text" && part.type !== "reasoning") return message
    const next = content.slice()
    next[index] = { ...part, text: `${part.text ?? ""}${input.delta}` }
    return { ...message, content: next } as unknown as SessionMessageInfo
  })
}

/**
 * Put one message change into a transcript store.
 *
 * A turn is almost entirely deltas — measured against the engine on 2026-09-16, 5132 of the 5330
 * events of a 150s turn, some 34 a second. Running each one through `applyDelta` walks every
 * message and allocates a new object for the one it changes, so the cost of a single character
 * grows with the length of the session; at 316 messages and 1230 parts the main thread stopped
 * answering, and the window stopped scrolling until the turn ended.
 *
 * Solid can write to a path inside the store, touching one part and telling only what reads it, so
 * a delta costs the same on the first message of a session as on the thousandth.
 *
 * A message that arrives or changes (`upserts`) is written the same way, merged into the one it
 * replaces. Handing the store a new list instead makes it walk every message it holds, tool outputs
 * included, and wakes everything that reads any of them: some 60ms per event at 600 messages, and a
 * step is nine of them. Merging also keeps the message on screen mounted, with its opened tools.
 *
 * What is left, messages being removed, goes through the change's own `apply`.
 */
export function applyTranscriptChange(
  setStore: (path: "data", ...rest: unknown[]) => void,
  change: {
    apply: (data: SessionMessageInfo[]) => SessionMessageInfo[]
    upserts?: () => SessionMessageInfo[]
    delta?: { messageID: string; partID: string; text: string }
  },
) {
  const delta = change.delta
  const upserts = change.upserts
  if (!delta && upserts)
    return batch(() =>
      upserts().forEach((message) => {
        // The filter sees every message, so it also says where the list ends.
        const seen = { count: 0, found: false }
        setStore(
          "data",
          (item: SessionMessageInfo) => {
            seen.count++
            if (item.id !== message.id) return false
            seen.found = true
            return true
          },
          reconcile(message, { key: "id" }),
        )
        if (!seen.found) setStore("data", seen.count, message)
      }),
    )
  if (!delta) return setStore("data", (current: SessionMessageInfo[]) => change.apply(current))
  setStore(
    "data",
    (message: SessionMessageInfo) => message.id === delta.messageID && message.type === "assistant",
    "content",
    (part: { id?: string; type?: string }) =>
      part.id === delta.partID && (part.type === "text" || part.type === "reasoning"),
    "text",
    (text: string | undefined) => `${text ?? ""}${delta.text}`,
  )
}
