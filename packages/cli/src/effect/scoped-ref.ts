import { Effect } from "effect"

const owners = new WeakMap<object, { base: unknown; bindings: { value: unknown }[] }>()

export function bindScopedRef<T>(ref: { current: T | undefined }, value: T | undefined) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const entry = owners.get(ref) ?? { base: ref.current, bindings: [] }
      const binding = { value }
      entry.bindings.push(binding)
      owners.set(ref, entry)
      ref.current = value
      return { entry, binding }
    }),
    ({ entry, binding }) => Effect.sync(() => {
      entry.bindings.splice(entry.bindings.indexOf(binding), 1)
      // An external override is not owned by this scope.
      if (ref.current === value) {
        ref.current = (entry.bindings.length > 0 ? entry.bindings.at(-1)?.value : entry.base) as T | undefined
      }
      if (entry.bindings.length === 0) owners.delete(ref)
    }),
  ).pipe(Effect.as(undefined))
}
