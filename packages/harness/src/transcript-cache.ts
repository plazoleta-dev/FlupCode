import type { SessionMessageInfo } from "./engine-types"

/**
 * The transcripts of the sessions read last, to draw one at once when the reader comes back to it
 * while the engine is asked again. The list is copied and its messages are not: a store that moves
 * to another session replaces them, it does not write into them.
 */
export function createTranscriptCache(limit = 5) {
  const held = new Map<string, SessionMessageInfo[]>()
  return {
    get: (sessionID: string) => held.get(sessionID),
    keep: (sessionID: string, messages: SessionMessageInfo[]) => {
      held.delete(sessionID)
      if (messages.length === 0) return
      held.set(sessionID, [...messages])
      if (held.size > limit) held.delete(held.keys().next().value!)
    },
  }
}
