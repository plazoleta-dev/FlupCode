import { Show, createSignal, onCleanup, onMount, type Component, type JSX } from "solid-js"
import type { AgentInfo } from "../engine-types"
import { DEFAULT_AGENT } from "../agents"
import { COWORK_AGENT } from "../chat"
import { t } from "../i18n"
import type { Delivery } from "../pending-prompts"
import { AgentMenu } from "./DockMenus"
import { DeliveryMenu } from "./DeliveryMenu"
import { Icon } from "./Icon"

type OptionsMenuProps = {
  agents: Pick<AgentInfo, "id">[]
  agent: string
  onAgentChange: (id: string) => void
  delivery: Delivery
  onDeliveryChange: (value: Delivery) => void
  /** Draws the session's "Adaptive" row; it reports a pause, which the button has to show. */
  adaptiveChip?: (onPaused: (paused: boolean) => void) => JSX.Element
}

/** What is not on its usual value, in the reader's words. The dock's button marks and names it. */
export function changedOptions(input: { agent?: string; delivery: Delivery; paused: boolean }) {
  return [
    input.agent && input.agent !== DEFAULT_AGENT && input.agent !== COWORK_AGENT ? input.agent : undefined,
    input.delivery === "queue" ? t("Queue") : undefined,
    input.paused ? t("Adaptive · paused") : undefined,
  ].filter((value) => value !== undefined)
}

/**
 * The dock's less used choices, behind one button: the agent, what a prompt does mid-turn, and the
 * adaptive layer. As buttons of their own they did not fit the bar. The permission mode stays out:
 * it says what the agent may do, so it is never a click away.
 *
 * Each row opens its own menu over the panel. The panel is hidden, not unmounted, while closed: the
 * adaptive row reads its state from the server and has to report a pause before anyone opens it.
 */
export const OptionsMenu: Component<OptionsMenuProps> = (props) => {
  const [open, setOpen] = createSignal(false)
  const [paused, setPaused] = createSignal(false)
  let root: HTMLDivElement | undefined
  let button: HTMLButtonElement | undefined

  onMount(() => {
    const onPointer = (event: MouseEvent) => {
      if (root && !root.contains(event.target as Node)) setOpen(false)
    }
    // Captured, so a row's menu is still there to be seen: Escape closes that one first.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !open()) return
      if (root?.querySelector(".fc-dock-popover, .fc-mode-popover")) return
      setOpen(false)
      button?.focus()
    }
    document.addEventListener("mousedown", onPointer)
    document.addEventListener("keydown", onKey, true)
    onCleanup(() => {
      document.removeEventListener("mousedown", onPointer)
      document.removeEventListener("keydown", onKey, true)
    })
  })

  const pickable = () => props.agents.length > 1
  const changed = () =>
    changedOptions({ agent: pickable() ? props.agent : undefined, delivery: props.delivery, paused: paused() })
  const title = () => [t("More options"), changed().join(", ")].filter(Boolean).join(": ")

  return (
    <div class="fc-dock-menu fc-options" ref={root}>
      <button
        ref={button}
        class="fc-dock-icon"
        classList={{ "fc-dock-open": open() }}
        type="button"
        title={title()}
        aria-label={title()}
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="sliders" size={18} weight={1.8} />
        <Show when={changed().length > 0}>
          <span class="fc-options-dot" aria-hidden="true" />
        </Show>
      </button>
      <div class="fc-options-panel" role="group" aria-label={t("More options")} hidden={!open()}>
        <Show when={pickable()}>
          <AgentMenu agents={props.agents} value={props.agent} onChange={props.onAgentChange} />
        </Show>
        <DeliveryMenu value={props.delivery} onChange={props.onDeliveryChange} />
        {props.adaptiveChip?.(setPaused)}
      </div>
    </div>
  )
}
