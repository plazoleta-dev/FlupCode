import { expect, test, type Page } from "@playwright/test"

const now = Date.now()

const session = {
  id: "ses_dock",
  projectID: "p",
  title: "Dock",
  agent: "cowork",
  metadata: { flupcodeCowork: true },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: now, updated: now },
  location: { directory: "/work/demo" },
}

const model = {
  id: "flash",
  providerID: "deepseek",
  modelID: "flash",
  name: "DeepSeek V4.1 Flash 1214 Fast",
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  request: { headers: {}, body: {} },
  variants: [{ id: "low" }, { id: "high" }],
  time: { released: now },
  cost: [],
  status: "active",
  enabled: true,
  limit: { context: 128_000, output: 8_000 },
}

/** A Cowork conversation with everything the dock can show at once: the case that ran out of room. */
async function openCowork(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem("flupcode.onboarded", JSON.stringify(true))
    window.localStorage.setItem("flupcode.serverUrl", JSON.stringify("http://127.0.0.1:9"))
    window.localStorage.setItem("flupcode.harnessServerUrl", JSON.stringify("http://127.0.0.1:9097"))
    window.localStorage.setItem("flupcode.view", JSON.stringify("chat"))
    window.localStorage.setItem("flupcode.chatMode", JSON.stringify("cowork"))
    window.localStorage.setItem("flupcode.selectedSession", JSON.stringify("ses_dock"))
    window.localStorage.setItem("flupcode.selectedModel", JSON.stringify({ providerID: "deepseek", id: "flash" }))
    window.localStorage.setItem("flupcode.permissionMode", JSON.stringify("bypass"))
  })
  await page.route("http://127.0.0.1:9097/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/harness/health")
      return route.fulfill({ json: { data: { healthy: true, capabilities: ["adaptive-session"] } } })
    if (path === "/harness/adaptive/sessions/ses_dock/turn")
      return route.fulfill({
        json: { data: { sessionID: "ses_dock", override: { paused: false, excludedSkills: [] } } },
      })
    if (path === "/harness/events") return new Promise(() => {})
    return route.fulfill({ json: { data: [] } })
  })
  await page.route("http://127.0.0.1:9/**", (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/info") return route.fulfill({ json: { version: "e2e" } })
    if (path === "/api/session") return route.fulfill({ json: { data: [session], cursor: {} } })
    if (path === "/api/session/active") return route.fulfill({ json: { data: {} } })
    if (path === "/api/session/ses_dock") return route.fulfill({ json: { data: session } })
    if (path === "/api/model") return route.fulfill({ json: { location: session.location, data: [model] } })
    if (path === "/api/provider")
      return route.fulfill({
        json: { location: session.location, data: [{ id: "deepseek", name: "DeepSeek", request: { headers: {}, body: {} } }] },
      })
    if (path === "/api/agent")
      return route.fulfill({
        json: {
          location: session.location,
          data: ["build", "cowork"].map((id) => ({
            id,
            mode: "primary",
            hidden: id === "cowork",
            request: { headers: {}, body: {} },
            permissions: [],
          })),
        },
      })
    if (path === "/api/event")
      return route.fulfill({ headers: { "content-type": "text/event-stream" }, body: "" })
    return route.fulfill({ json: { data: [], cursor: {} } })
  })
  await page.goto("/")
  await expect(page.locator(".fc-composer .fc-composer-right .fc-dock-text")).toContainText("DeepSeek")
}

/** Pairs of dock controls that cover each other, and any that leave the bar. */
const clashes = (page: Page) =>
  page.locator(".fc-composer-bottom").evaluate((bar) => {
    const edge = bar.getBoundingClientRect()
    const boxes = [...bar.querySelectorAll("button")]
      .map((button) => ({ name: button.textContent || button.title, box: button.getBoundingClientRect() }))
      .filter((entry) => entry.box.width > 0)
    return [
      ...boxes.flatMap((a, index) =>
        boxes
          .slice(index + 1)
          .filter(
            (b) =>
              a.box.left < b.box.right - 1 &&
              b.box.left < a.box.right - 1 &&
              a.box.top < b.box.bottom - 1 &&
              b.box.top < a.box.bottom - 1,
          )
          .map((b) => `${a.name} / ${b.name}`),
      ),
      ...boxes.filter((a) => a.box.left < edge.left - 1 || a.box.right > edge.right + 1).map((a) => `${a.name} out`),
    ]
  })

for (const width of [1440, 1100, 1000, 920, 860]) {
  test(`no dock control covers another in a ${width}px window`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await openCowork(page)
    await expect(page.locator(".fc-composer .fc-mode-button").first()).toContainText("Bypass")
    await expect(page.locator(".fc-composer .fc-effort-button")).toBeVisible()
    expect(await clashes(page)).toEqual([])
  })
}

test("the options menu holds the agent, the delivery and the adaptive layer", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 })
  await openCowork(page)
  const button = page.locator(".fc-options > .fc-dock-icon")
  const panel = page.locator(".fc-options-panel")
  await expect(panel).toBeHidden()

  await button.click()
  await expect(panel.getByRole("button", { name: "Agent", exact: true })).toBeVisible()
  await expect(panel.locator(".fc-delivery")).toContainText("Steer")
  await expect(panel.locator(".fc-adaptive-chip")).toContainText("Adaptive")

  // Picking in a row's menu returns to the panel, which shows the new value.
  await panel.locator(".fc-delivery .fc-mode-button").click()
  await panel.locator('[data-delivery="queue"]').click()
  await expect(panel.locator(".fc-delivery .fc-mode-button")).toContainText("Queue")
  await expect(button).toHaveAccessibleName("More options: Queue")

  // Escape closes the row's menu first, and the panel with the next one.
  await panel.locator(".fc-delivery .fc-mode-button").click()
  await page.keyboard.press("Escape")
  await expect(panel.locator(".fc-mode-popover")).toHaveCount(0)
  await expect(panel).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(panel).toBeHidden()
})
