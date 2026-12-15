import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "../../src/storage"
import { Instance, InstanceBusyError } from "../../src/project/instance"

afterEach(() => {
  Database.resume()
  Instance.resumeAdmission()
})

describe("migration engine quiesce and DB suspend", () => {
  test("Database.suspend closes loaded client, blocks reopen with DatabaseSuspendedError, and resume re-enables access", () => {
    // Open the DB first so Client.isLoaded() is true.
    Database.Client()
    expect(Database.Client.isLoaded()).toBe(true)

    const res = Database.suspend()
    expect(res.closed).toBe(true)
    expect(Database.Client.isLoaded()).toBe(false)
    expect(Database.isSuspended()).toBe(true)

    expect(() => Database.Client()).toThrow(Database.DatabaseSuspendedError)
    expect(() => Database.use(() => 1)).toThrow(Database.DatabaseSuspendedError)
    expect(() => Database.transaction(() => 1)).toThrow(Database.DatabaseSuspendedError)

    // Suspending again while already unloaded does not reopen the DB.
    expect(Database.suspend()).toEqual({ closed: false })
    expect(Database.Client.isLoaded()).toBe(false)

    Database.resume()
    expect(Database.isSuspended()).toBe(false)
    expect(() => Database.Client()).not.toThrow()
    expect(Database.Client.isLoaded()).toBe(true)
  })

  test("Database.close on unloaded client is a no-op", () => {
    Database.close()
    expect(Database.Client.isLoaded()).toBe(false)
    Database.close()
    expect(Database.Client.isLoaded()).toBe(false)
  })

  test("Instance.quiesce waits for active claim to release, blocks new admissions while quiesced, and rejects on timeout", async () => {
    const dir = process.cwd()
    const release = Instance.claim(dir)

    // Timeout while claim is held -> rejects and restores admission.
    await expect(Instance.quiesce({ timeoutMs: 120 })).rejects.toThrow(/did not drain/)
    const release2 = Instance.claim(dir)
    release2()

    // Release active claim asynchronously -> quiesce waits and resolves.
    setTimeout(() => release(), 60)
    await Instance.quiesce({ timeoutMs: 2000 })

    // New admissions are blocked while quiesced.
    expect(() => Instance.claim(dir)).toThrow(InstanceBusyError)
    await expect(Instance.provide({ directory: dir, fn: () => 1 })).rejects.toThrow(InstanceBusyError)

    Instance.resumeAdmission()
    const release3 = Instance.claim(dir)
    release3()
  })
})
