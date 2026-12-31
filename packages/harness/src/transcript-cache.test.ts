import { expect, test } from "bun:test"
import { createStore, reconcile, unwrap } from "solid-js/store"
import type { SessionMessageInfo } from "./engine-types"
import { createTranscriptCache } from "./transcript-cache"

const message = (id: string, text: string) =>
  ({ id, type: "user", text, time: { created: 1 } }) as unknown as SessionMessageInfo

test("a transcript survives the store moving to another session and back", () => {
  const cache = createTranscriptCache()
  const [state, setState] = createStore({ sessionID: "a", data: [message("a1", "one"), message("a2", "two")] })
  cache.keep("a", unwrap(state.data))
  setState(reconcile({ sessionID: "b", data: [message("b1", "other")] }, { key: "id" }))
  expect(cache.get("a")).toEqual([message("a1", "one"), message("a2", "two")])
  setState(reconcile({ sessionID: "a", data: cache.get("a")! }, { key: "id" }))
  // The engine's own copy then corrects what moved meanwhile.
  setState(reconcile({ sessionID: "a", data: [message("a1", "one"), message("a3", "three")] }, { key: "id" }))
  expect(state.data.map((item) => item.id)).toEqual(["a1", "a3"])
})

test("only the sessions read last are held, and an empty one never is", () => {
  const cache = createTranscriptCache(2)
  ;["a", "b", "c"].forEach((id) => cache.keep(id, [message(id, id)]))
  cache.keep("d", [])
  expect(["a", "b", "c", "d"].map((id) => cache.get(id)?.length)).toEqual([undefined, 1, 1, undefined])
})
