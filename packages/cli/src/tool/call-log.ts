import { Cause, Context, Effect, Exit } from "effect"
import * as Log from "@/util/log"

// Only the executing Bash fiber can supply process observations. Neither tool
// output nor mutable plugin metadata is a source of diagnostic fields.
export const BashCall = Context.Reference<{
  spawned(): void
  result?: Log.BashOutcome
} | undefined>("~opencode/BashCallLog", { defaultValue: () => undefined })

export function withCallLog<A, E, R>(
  call: { name: string; messageID: string; callID: string; bash: boolean; signal?: AbortSignal },
  body: Effect.Effect<A, E, R>,
) {
  return Effect.suspend(() => {
    const log = Log.startToolCall(call.name, call.messageID, call.callID)
    if (!log) return body
    const bash: typeof BashCall.Service = call.bash ? { spawned: log.spawned } : undefined
    return Effect.acquireUseRelease(
      // Persist start before a synchronous body can block or terminate the process.
      Effect.promise(async () => {
        await log.started
        return performance.now()
      }),
      () => Effect.provideService(body, BashCall, bash),
      (start, exit) => Effect.promise(() => {
        const interrupted = call.signal?.aborted || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        return log.end(Math.round(performance.now() - start), bash && (bash.result ?? {
          outcome: interrupted ? "aborted" : "failed",
        }))
      }),
    )
  })
}
