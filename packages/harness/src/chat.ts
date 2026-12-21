/**
 * Conversations (chats) next to code sessions, like Claude's Chat / Cowork tabs.
 *
 * The engine has no chat concept: a chat is a session in the engine's own state folder (from
 * `GET /path`, so every client of that engine sees the same chats), with every tool denied except
 * the web ones, prompted through the legacy endpoint because only it accepts a system prompt.
 *
 * Cowork is the other class of conversation: a chat that runs in the selected project folder with
 * the same permission modes as Code, marked by session metadata or the original `cowork` agent. See ADR-0013.
 */

export type AppView = "code" | "chat"

/** The two kinds of conversation in the chat tab: plain chat, and chat with project access. */
export type ChatClass = "chat" | "cowork"

/** The native agent that marks a session as Cowork (ADR-0013). */
export const COWORK_AGENT = "cowork"

/** Chats can talk and read the web, nothing on the user's computer. Later rules win. */
export const CHAT_PERMISSION: Array<{ permission: string; pattern: string; action: "allow" | "deny" }> = [
  { permission: "*", pattern: "*", action: "deny" },
  { permission: "webfetch", pattern: "*", action: "allow" },
  { permission: "websearch", pattern: "*", action: "allow" },
]

export const CHAT_SYSTEM = [
  "You are in chat mode: a friendly, helpful conversational assistant.",
  "This is a conversation, not a coding task. There is no project folder, and you cannot read, write or run anything on the user's computer.",
  "When it helps, you can search and read the web.",
  "Answer in the user's language, conversationally, with clear formatting.",
].join("\n")

export const COWORK_SYSTEM = [
  "You are in cowork mode: a friendly, helpful assistant working in the user's project folder.",
  "Unlike a plain chat, you can read, write and run things in that project, and use its tools.",
  "When the user asks for a file or a change, make it instead of only describing it.",
  "Answer in the user's language, conversationally, with clear formatting.",
].join("\n")

// A chosen agent supplies its own capabilities. The default prompt assumes full project access.
export function coworkSystem(agent: string) {
  return agent === COWORK_AGENT
    ? COWORK_SYSTEM
    : "You are in cowork mode. Follow your selected agent’s instructions and permissions. Answer in the user’s language."
}

/**
 * The session instructions FlupCode keeps on the engine: the mode's system prompt (Chat or Cowork)
 * and the project's notes (H-37). The engine puts them in the system prompt and appends any change
 * later, so each is its own entry and only the one that changed is sent again.
 */
export const INSTRUCTION_SYSTEM = "flupcode.system"
export const INSTRUCTION_NOTES = "flupcode.notes"

export function isChatSession(session: { location?: { directory?: string } }, chatsDirectory: string | undefined) {
  return !!chatsDirectory && session.location?.directory === chatsDirectory
}

/** Existing conversations predate the metadata marker. */
export function isCoworkSession(session: { agent?: string; cowork?: boolean }) {
  return session.cowork === true || session.agent === COWORK_AGENT
}

/** Which conversation class a session belongs to, or undefined for a code session. */
export function sessionChatClass(
  session: { agent?: string; cowork?: boolean; location?: { directory?: string } },
  chatsDirectory: string | undefined,
): ChatClass | undefined {
  if (isCoworkSession(session)) return "cowork"
  if (isChatSession(session, chatsDirectory)) return "chat"
  return undefined
}


/** The home greeting for the time of day, as an i18n key and its params. */
export function chatGreeting(name: string, hour: number) {
  const trimmed = name.trim()
  const part = hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 20 ? "afternoon" : "evening"
  const key = { morning: "Good morning", afternoon: "Good afternoon", evening: "Good evening" }[part]
  return trimmed ? { key: `${key}, {name}`, params: { name: trimmed } } : { key, params: undefined }
}

/** Starters under the empty chat input; each fills the input with the beginning of a prompt. */
export const CHAT_STARTERS = [
  { id: "write", label: "Write", prompt: "Help me write " },
  { id: "learn", label: "Learn", prompt: "Explain to me " },
  { id: "ideas", label: "Brainstorm", prompt: "Give me ideas for " },
  { id: "web", label: "Search the web", prompt: "Search the web for " },
] as const

/** Attachments as legacy file parts: data URIs carry their mime type. */
export function chatFileParts(files: Array<{ uri: string; name?: string }>) {
  return files.map((file) => ({
    type: "file" as const,
    mime: /^data:([^;,]+)/.exec(file.uri)?.[1] ?? "application/octet-stream",
    url: file.uri,
    ...(file.name ? { filename: file.name } : {}),
  }))
}
