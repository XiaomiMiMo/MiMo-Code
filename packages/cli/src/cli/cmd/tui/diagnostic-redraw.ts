import type { CliRenderer } from "@opentui/core"

type NativeRenderer = {
  rendererPtr: CliRenderer["rendererPtr"]
  lib: { render(ptr: CliRenderer["rendererPtr"], force: boolean): void }
  renderNative(): void
}

const pending = new WeakSet<CliRenderer>()

export function requestDiagnosticRedraw(renderer: CliRenderer) {
  if (renderer.isDestroyed || renderer.screenMode !== "alternate-screen" || pending.has(renderer)) return

  // OpenTUI 0.1.101 does not expose a full-redraw API. Override only this
  // renderer's next native frame and leave the layout and input state alone.
  const native = renderer as unknown as NativeRenderer
  const original = native.renderNative
  if (typeof original !== "function" || typeof native.lib?.render !== "function") return

  pending.add(renderer)
  native.renderNative = () => {
    native.renderNative = original
    pending.delete(renderer)
    native.lib.render(native.rendererPtr, true)
  }
  renderer.requestRender()
}
