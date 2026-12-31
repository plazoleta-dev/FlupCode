import { createEffect, onCleanup, untrack } from "solid-js"
import { createClient } from "../../client"
import { t } from "../../i18n"
import { applyTranscriptChange } from "../../transcript"
import { pendingPrompts } from "../../pending-prompts"
import { publishSessionEvent } from "../../session-events"
import { createV2Transcript } from "../../engine/v2-events"
import type { AppStores } from "../../app-context"

/**
 * Following the engine (V2-21): its one event stream, applied to the sessions, the transcript and the
 * lists that hang off them, and the resync that covers what a stream cannot replay.
 */
export function createEngineEvents(app: AppStores) {
  const notify = (title: string, body: string) => {
    if (!app.settings.notifications()) return
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return
    if (!document.hidden) return
    new Notification(title, { body })
  }

  let refetchTimer: ReturnType<typeof setTimeout> | undefined
  let pendingMessages = false
  let pendingSessions = false
  const scheduleRefetch = (messages: boolean, sessions: boolean) => {
    pendingMessages = pendingMessages || messages
    pendingSessions = pendingSessions || sessions
    if (refetchTimer) return
    refetchTimer = setTimeout(() => {
      refetchTimer = undefined
      const wantMessages = pendingMessages
      const wantSessions = pendingSessions
      pendingMessages = false
      pendingSessions = false
      if (wantMessages) scheduleTranscriptReconcile()
      if (wantSessions) void app.sessions.refetchSessions()
    }, 300)
  }
  /**
   * Re-read the transcript and the working tree from the engine.
   *
   * Only worth doing when a turn ends. The transcript is built from the engine's own events, so
   * asking for it again mid-turn re-reads what the store already holds — the whole history, which
   * on a long session is megabytes and grows as the turn goes. Measured against a real one: 3.6MB,
   * seven times in thirty seconds, alongside `/vcs/status` at 400ms a call. That was most of the
   * traffic that pinned the window to the browser's six connections and stopped it answering.
   */
  const reconcileTranscript = () => {
    void app.sessions.refetchMessages()
    void app.workspace.refetchVcsInfo()
    void app.workspace.refetchVcsStatus()
  }
  let reconcileWhenIdle = false
  const scheduleTranscriptReconcile = () => {
    // Mid-turn the store is already following along; wait for the end rather than re-reading it all.
    if (app.sessions.runState()[app.sessions.selected() ?? ""] === true) {
      reconcileWhenIdle = true
      return
    }
    reconcileTranscript()
  }
  const turnEnded = (sessionID: string) => {
    // Reconcile on every turn end, not only when a refetch was asked for mid-turn: a run whose
    // folder no stream is following is seen only by the poll, and this is the refetch that turns
    // its finished answer into something the reader can see.
    if (sessionID !== app.sessions.selected()) return
    reconcileWhenIdle = false
    reconcileTranscript()
  }
  onCleanup(() => {
    if (refetchTimer) clearTimeout(refetchTimer)
  })

  /**
   * Which sessions are working, asked of the engine itself.
   *
   * Events only report what happens while a stream is open, so a run that started before this window
   * connected — one followed from the desktop, say — has no event to announce it. The engine answers
   * for every folder at once.
   */
  const resyncRuns = async (engine: ReturnType<typeof createClient>) => {
    const running = await engine.session.active()
    // Only a listed session is cleared: the one being created now may not have reached the engine.
    ;(untrack(app.sessions.sessionList) ?? [])
      .filter((session) => app.sessions.runState()[session.id] === true && !running.has(session.id))
      .forEach((session) => app.sessions.setRunning(session.id, false))
    running.forEach((id) => {
      app.sessions.setRunning(id, true)
      app.sessions.watchRun(id, 2000)
    })
  }

  createEffect(() => {
    if (!app.connection.ready()) return
    const url = app.connection.serverUrl()
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void (async () => {
      for (let attempt = 0; !controller.signal.aborted; attempt++) {
        app.sessions.setStreamState(attempt === 0 ? "connecting" : "reconnecting")
        // Reconnecting means the socket was lost, and an engine that came back under a new process
        // may carry a new configuration: ask the cached lists again. A restart the health poll did
        // not catch still lands here.
        if (attempt > 0) app.connection.setServerReload((count) => count + 1)
        // Neither line can replay what this stream missed (2.x calls its stream volatile by
        // contract, and 1.x has no Last-Event-ID), so every connection resyncs the state the events
        // would have carried. Missing the blocked ones is the worst of it — an agent stuck on a
        // permission with no dock to answer it. Untracked: this effect owns the global stream, and
        // re-running it on every change of the session list or the open session would drop and
        // reopen that stream for no reason.
        const resync = () => {
          void untrack(() => resyncRuns(createClient(url))).catch(() => undefined)
          void app.sessions.refetchPermissions()
          void app.sessions.refetchQuestions()
          void app.sessions.refetchBlocked()
        }
        // A reconnection waits for the new stream's first event (`server.connected` on both lines):
        // asked before the stream was open, whatever happened between the answers and the opening
        // was lost for good.
        let synced = attempt === 0
        if (synced) resync()
        try {
          // A 2.x engine streams the transcript here instead of on each folder's stream (V2-21). What
          // it holds is only good for this connection: after a gap the resync starts over.
          const v2Transcript = createV2Transcript()
          for await (const event of createClient(url).event.subscribe({ signal: controller.signal })) {
            attempt = 0
            app.sessions.setStreamState("live")
            if (!synced) {
              synced = true
              resync()
              scheduleRefetch(true, true)
              publishSessionEvent({ kind: "changed" })
            }
            const type = event.type ?? ""
            const payload = (event as { data?: { sessionID?: string; delta?: string } }).data
            app.sessions.trackActivity(
              type,
              payload as
                | { sessionID?: string; status?: { type?: string; message?: string; attempt?: number } }
                | undefined,
            )
            // A prompt queued, steered or cancelled from anywhere: the open session's inbox is reread.
            if (type.startsWith("session.inbox.") && type !== "session.inbox.delivered" && payload?.sessionID) {
              if (type === "session.inbox.cancelled")
                pendingPrompts.remove((payload as { inboxID?: string }).inboxID ?? "")
              if (payload.sessionID === app.sessions.selected()) void app.sessions.readInbox(payload.sessionID)
            }
            if (payload?.sessionID && type.startsWith("session.compaction."))
              app.sessions.fold(
                payload.sessionID,
                type === "session.compaction.started" || type === "session.compaction.delta",
              )
            if (payload?.sessionID && type.startsWith("session.execution.") && type !== "session.execution.started")
              app.sessions.fold(payload.sessionID, false)
            const v2 = v2Transcript.reduce(event)
            if (v2) {
              if (type === "session.execution.started") {
                publishSessionEvent({ kind: "turn", sessionID: v2.sessionID })
                if (v2.sessionID === app.sessions.selected()) app.sessions.setStreamedChars(0)
              }
              if (v2.apply) {
                const change = { apply: v2.apply, upserts: v2.upserts, chars: v2.chars, delta: v2.delta }
                publishSessionEvent({ kind: "message", sessionID: v2.sessionID, ...change })
                if (v2.sessionID === app.sessions.selected()) {
                  app.sessions.setStreamedChars((value) => value + v2.chars)
                  applyTranscriptChange(app.sessions.setMessageData, change)
                }
              }
              if (v2.stale) scheduleRefetch(true, false)
              // The end of a turn reconciles against the engine's own copy.
              const ended = type.startsWith("session.execution.") && type !== "session.execution.started"
              if (ended || type === "session.revert.committed") scheduleRefetch(true, true)
              continue
            }
            // The engine rebuilds its catalog from models.dev on its own schedule (and when an
            // integration connects). The list it serves moves with it, so the picker must not keep
            // offering the snapshot taken when the page loaded.
            // 2.x reads a folder's branch in the background and says when it is known.
            if (type === "vcs.branch.updated") {
              void app.workspace.refetchVcsInfo()
              continue
            }
            // An MCP server's status, tools or resources moved: 2.x says so for each (V2-23), 1.x only
            // for tools.
            if (type.startsWith("mcp.")) {
              void app.catalog.refetchMcp()
              if (type === "mcp.resources.changed") void app.catalog.refetchMcpResources()
              continue
            }
            // 2.x splits the same news across models, providers and its models.dev refresh.
            if (
              type === "catalog.updated" ||
              type === "model.updated" ||
              type === "provider.updated" ||
              type === "models-dev.refreshed"
            ) {
              void app.catalog.refetchModels()
              continue
            }
            // 2.x asks its questions as forms (`form.*`).
            const question = type.startsWith("form.")
            if (type.startsWith("permission.") || question) {
              app.sessions.setActivityTick((value) => value + 1)
              publishSessionEvent({ kind: "requests" })
            }
            if (type.startsWith("permission.")) {
              if (type === "permission.asked") notify(t("Permission needed"), "")
              void app.sessions.refetchPermissions()
              void app.sessions.refetchBlocked()
            } else if (question) {
              if (type === "form.created") notify(t("Question asked"), "")
              void app.sessions.refetchQuestions()
              void app.sessions.refetchBlocked()
            } else if (type.startsWith("session.")) {
              scheduleRefetch(false, true)
            }
          }
        } catch {
          if (controller.signal.aborted) return
        }
        if (controller.signal.aborted) return
        // A stream that dropped before saying a word still came back from a gap: resync anyway, or
        // a connection that keeps failing that way would never catch up.
        if (!synced) {
          resync()
          scheduleRefetch(true, true)
          publishSessionEvent({ kind: "changed" })
        }
        app.sessions.setStreamState("reconnecting")
        await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 500 * 2 ** attempt)))
      }
    })()
  })

  return {
    turnEnded,
  }
}

export type EngineEventsStore = ReturnType<typeof createEngineEvents>
