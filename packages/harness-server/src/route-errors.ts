/**
 * What a route answers about a failure it did not expect. A thrown value can carry a stack trace or
 * name the machine the binary was built on: the log keeps that detail, the answer does not, and says
 * what to do instead (as `action-routes.ts` does for the action runner).
 */
export function internalErrorMessage(what: string, cause: unknown) {
  console.error(`[flupcode] ${what} failed with an internal error:`, cause)
  return `${what} failed. Try again; if it keeps failing, restart the harness.`
}

/** A thrown Error's own message for a 4xx answer: never its stack, nor the string form of a non-Error. */
export function causeMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}
