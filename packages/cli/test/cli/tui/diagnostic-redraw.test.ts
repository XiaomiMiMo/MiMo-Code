import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { requestDiagnosticRedraw } from "../../../src/cli/cmd/tui/diagnostic-redraw"

test("requests exactly one forced frame on the actual renderer", async () => {
  const { renderer, renderOnce } = await createTestRenderer({ width: 32, height: 8, screenMode: "alternate-screen" })
  const native = renderer as unknown as {
    lib: { render(ptr: typeof renderer.rendererPtr, force: boolean): void }
  }
  const original = native.lib.render
  const forces: boolean[] = []
  native.lib.render = function (ptr, force) {
    forces.push(force)
    return original.call(this, ptr, force)
  }
  try {
    await renderOnce()
    requestDiagnosticRedraw(renderer)
    requestDiagnosticRedraw(renderer)
    await renderOnce()
    await renderOnce()

    expect(forces).toEqual([false, true, false])
    expect([renderer.width, renderer.height]).toEqual([32, 8])
  } finally {
    native.lib.render = original
    renderer.destroy()
  }
})
