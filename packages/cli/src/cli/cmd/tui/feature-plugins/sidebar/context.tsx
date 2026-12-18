import type { AssistantMessage } from "@mimo-ai/sdk/v2"
import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@mimo-ai/plugin/tui"
import { Show, createMemo } from "solid-js"
import { formatSessionSpeed, sessionSpeedStats } from "./tps"
import * as Model from "@tui/util/model"
import { Token } from "@/util"

const id = "internal:sidebar-context"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function ContextSidebar(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const msg = createMemo(() => props.api.state.session.messages(props.session_id))
  const cost = createMemo(() => msg().reduce((sum, item) => sum + (item.role === "assistant" ? item.cost : 0), 0))
  const speedLabel = createMemo(() => formatSessionSpeed(sessionSpeedStats(msg())))

  const state = createMemo(() => {
    const last = msg().findLast((item): item is AssistantMessage => item.role === "assistant" && item.tokens.output > 0)
    if (!last) {
      return {
        tokens: 0,
        percent: null,
        limit: null,
      }
    }

    const tokens =
      last.tokens.input + last.tokens.output + last.tokens.reasoning + last.tokens.cache.read + last.tokens.cache.write
    const model = props.api.state.provider.find((item) => item.id === last.providerID)?.models[last.modelID]
    const win = Model.contextWindow(props.api.state.config, model)
    return {
      tokens,
      percent: win ? Math.round((tokens / win.effective) * 100) : null,
      limit: win,
    }
  })

  return (
    <box>
      <text fg={theme().text}>
        <b>Context</b>
      </text>
      <text fg={theme().textMuted}>{state().tokens.toLocaleString()} tokens</text>
      <text fg={theme().textMuted}>{state().percent ?? 0}% used</text>
      <Show when={state().limit}>
        {(win) => (
          <text fg={theme().textMuted}>
            limit {Token.format(win().effective)}
            {win().source === "config" ? ` of ${Token.format(win().hard)}` : ""}
          </text>
        )}
      </Show>
      <Show when={speedLabel()}>{(label) => <text fg={theme().textMuted}>{label()}</text>}</Show>
      <text fg={theme().textMuted}>{money.format(cost())} spent</text>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      sidebar_content(_ctx, props) {
        return <ContextSidebar api={api} session_id={props.session_id} />
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id,
  tui,
}

export default plugin
