import { eq } from "drizzle-orm"
import { Effect, Layer, Option, Schema, Context } from "effect"

import { Database } from "@/storage"
import { AccountStateTable, AccountTable } from "./account.sql"
import { AccessToken, AccountID, AccountRepoError, Info, OrgID, RefreshToken } from "./schema"
import { normalizeServerUrl } from "./url"

export type AccountRow = (typeof AccountTable)["$inferSelect"]

type DbClient = Parameters<typeof Database.use>[0] extends (db: infer T) => unknown ? T : never
type DbTransactionCallback<A> = Parameters<typeof Database.transaction<A>>[0]

const ACCOUNT_STATE_ID = 1

export interface Interface {
  readonly active: () => Effect.Effect<Option.Option<Info>, AccountRepoError>
  readonly list: () => Effect.Effect<Info[], AccountRepoError>
  readonly remove: (accountID: AccountID) => Effect.Effect<void, AccountRepoError>
  readonly use: (accountID: AccountID, orgID: Option.Option<OrgID>) => Effect.Effect<void, AccountRepoError>
  readonly getRow: (accountID: AccountID) => Effect.Effect<Option.Option<AccountRow>, AccountRepoError>
  readonly persistToken: (input: {
    accountID: AccountID
    accessToken: AccessToken
    refreshToken: RefreshToken
    expiry: Option.Option<number>
  }) => Effect.Effect<void, AccountRepoError>
  readonly persistAccount: (input: {
    id: AccountID
    email: string
    url: string
    accessToken: AccessToken
    refreshToken: RefreshToken
    expiry: number
    orgID: Option.Option<OrgID>
  }) => Effect.Effect<void, AccountRepoError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AccountRepo") {}

export const layer: Layer.Layer<Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const decode = Schema.decodeUnknownSync(Info)

    const query = <A>(f: DbTransactionCallback<A>) =>
      Effect.try({
        try: () => Database.use(f),
        catch: (cause) => new AccountRepoError({ message: "Database operation failed", cause }),
      })

    const tx = <A>(f: DbTransactionCallback<A>) =>
      Effect.try({
        try: () => Database.transaction(f),
        catch: (cause) => new AccountRepoError({ message: "Database operation failed", cause }),
      })

    const activeState = (db: DbClient) =>
      db.select().from(AccountStateTable).where(eq(AccountStateTable.id, ACCOUNT_STATE_ID)).get()

    const current = (db: DbClient) => {
      const st = activeState(db)
      if (!st?.active_account_id) return
      const account = db.select().from(AccountTable).where(eq(AccountTable.id, st.active_account_id)).get()
      if (!account) return
      return { ...account, active_org_id: st.active_org_id ?? null }
    }

    const state = (db: DbClient, accountID: AccountID, orgID: Option.Option<OrgID>) => {
      const id = Option.getOrNull(orgID)
      return db
        .insert(AccountStateTable)
        .values({ id: ACCOUNT_STATE_ID, active_account_id: accountID, active_org_id: id })
        .onConflictDoUpdate({
          target: AccountStateTable.id,
          set: { active_account_id: accountID, active_org_id: id },
        })
        .run()
    }

    const active = Effect.fn("AccountRepo.active")(() =>
      query((db) => {
        const row = current(db)
        return row ? Option.some(decode(row)) : Option.none<Info>()
      }),
    )

    const list = Effect.fn("AccountRepo.list")(() =>
      query((db) => {
        const st = activeState(db)
        return db
          .select()
          .from(AccountTable)
          .all()
          .map((row: AccountRow) =>
            decode({
              ...row,
              active_org_id: st?.active_account_id === row.id ? (st.active_org_id ?? null) : null,
            }),
          )
      }),
    )

    const remove = Effect.fn("AccountRepo.remove")((accountID: AccountID) =>
      tx((db) => {
        db.update(AccountStateTable)
          .set({ active_account_id: null, active_org_id: null })
          .where(eq(AccountStateTable.active_account_id, accountID))
          .run()
        db.delete(AccountTable).where(eq(AccountTable.id, accountID)).run()
      }).pipe(Effect.asVoid),
    )

    const use = Effect.fn("AccountRepo.use")((accountID: AccountID, orgID: Option.Option<OrgID>) =>
      tx((db) => {
        const existing = db
          .select({ id: AccountTable.id })
          .from(AccountTable)
          .where(eq(AccountTable.id, accountID))
          .get()
        if (!existing) return false
        state(db, accountID, orgID)
        return true
      }).pipe(
        Effect.flatMap((updated) =>
          updated ? Effect.void : Effect.fail(new AccountRepoError({ message: `Account not found: ${accountID}` })),
        ),
      ),
    )

    const getRow = Effect.fn("AccountRepo.getRow")((accountID: AccountID) =>
      query((db) => db.select().from(AccountTable).where(eq(AccountTable.id, accountID)).get()).pipe(
        Effect.map(Option.fromNullishOr),
      ),
    )

    const persistToken: Interface["persistToken"] = Effect.fn("AccountRepo.persistToken")((input) =>
      tx((db) =>
        db
          .update(AccountTable)
          .set({
            access_token: input.accessToken,
            refresh_token: input.refreshToken,
            token_expiry: Option.getOrNull(input.expiry),
          })
          .where(eq(AccountTable.id, input.accountID))
          .returning({ id: AccountTable.id })
          .get(),
      ).pipe(
        Effect.flatMap((updated) =>
          updated
            ? Effect.void
            : Effect.fail(new AccountRepoError({ message: `Account not found: ${input.accountID}` })),
        ),
      ),
    )

    const persistAccount: Interface["persistAccount"] = Effect.fn("AccountRepo.persistAccount")((input) =>
      tx((db) => {
        const url = normalizeServerUrl(input.url)

        db.insert(AccountTable)
          .values({
            id: input.id,
            email: input.email,
            url,
            access_token: input.accessToken,
            refresh_token: input.refreshToken,
            token_expiry: input.expiry,
          })
          .onConflictDoUpdate({
            target: AccountTable.id,
            set: {
              email: input.email,
              url,
              access_token: input.accessToken,
              refresh_token: input.refreshToken,
              token_expiry: input.expiry,
            },
          })
          .run()
        void state(db, input.id, input.orgID)
      }).pipe(Effect.asVoid),
    )

    return Service.of({
      active,
      list,
      remove,
      use,
      getRow,
      persistToken,
      persistAccount,
    })
  }),
)

export * as AccountRepo from "./repo"
