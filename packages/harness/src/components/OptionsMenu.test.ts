import { expect, test } from "bun:test"
import { changedOptions } from "./OptionsMenu"

test("the usual choices leave the dock's button unmarked", () => {
  expect(changedOptions({ agent: "plan", delivery: "steer", paused: false })).toEqual([])
  expect(changedOptions({ agent: "cowork", delivery: "steer", paused: false })).toEqual([])
  expect(changedOptions({ delivery: "steer", paused: false })).toEqual([])
})

test("every choice off its usual value is named", () => {
  expect(changedOptions({ agent: "reviewer", delivery: "queue", paused: true })).toEqual([
    "reviewer",
    "Queue",
    "Adaptive · paused",
  ])
})
