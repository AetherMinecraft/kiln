import { randomUUID } from "node:crypto"

import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, vi } from "vite-plus/test"

import { InstanceDirectory } from "@/effect/instance-ids"
import { disposeAppRuntime } from "@/effect/runtime"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import {
  insertGrant,
  insertInstance,
  insertRelay,
  insertRows,
  insertUser,
} from "@/test/seed"

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))

const relayId = "1".repeat(12)
const serverId = "b".repeat(12)
const ownerId = "owner"

// The Relay is the boundary: every file change it was asked for.
const relay = vi.hoisted(() => ({
  changes: [] as Array<Record<string, unknown>>,
}))

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    _relay: unknown,
    operation: string,
    payload: Record<string, unknown>
  ) => {
    if (operation !== "instance.files.sync.prepare") {
      throw new Error(`Unexpected Relay operation ${operation}`)
    }
    relay.changes.push(payload)
    return {
      deploymentId: payload.deploymentId,
      stagingPath: payload.stagingPath,
      prepared: true,
    }
  },
}))

afterAll(() => disposeAppRuntime())

const seed = (permissions: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* resetDatabase
    relay.changes.length = 0
    yield* insertRelay(relayId)
    yield* insertUser(ownerId, { emailVerifiedAt: new Date() })
    const grant = randomUUID()
    yield* insertGrant({
      id: grant,
      relayId,
      resourceId: relayId,
      resourceType: "relay",
      state: "active",
      userId: ownerId,
    })
    yield* insertRows(
      "access_selection",
      permissions.map((permission) => ({
        access_id: grant,
        selection_kind: "permission",
        selection_key: permission,
      }))
    )
    const directory = yield* InstanceDirectory
    yield* directory.claim("relay", relayId, relayId)
    yield* directory.claim("server", serverId, relayId)
    yield* insertInstance(relayId, serverId, { display_name: "Survival" })
    return (yield* insertCliCredential(ownerId)).token
  })

const change = (
  token: string,
  id: string,
  verb: "sync/prepare" | "sync/activate",
  body: Record<string, unknown>
) =>
  askCliApi(`/instances/${id}/files/${verb}`, { token, method: "POST", body })

describeMysql("syncing files from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "requires delete permission at both stages of a managed game server sync",
      () =>
        Effect.gen(function* () {
          const token = yield* seed([
            "instance.read",
            "instance.files.read",
            "instance.files.write",
          ])
          const deploymentId = randomUUID()
          const deployment = {
            deploymentId,
            stagingPath: `.kiln/deployments/${deploymentId}`,
          }
          const refused = yield* change(token, serverId, "sync/prepare", {
            ...deployment,
            deleteManaged: true,
          })
          assert.strictEqual(refused.status, 403, refused.text)
          const prepared = yield* change(token, serverId, "sync/prepare", {
            ...deployment,
            deleteManaged: false,
          })
          assert.strictEqual(prepared.status, 200, prepared.text)
          const activation = yield* change(token, serverId, "sync/activate", {
            ...deployment,
            files: [],
            directories: [],
            maxDelete: 1,
            deletions: [{ path: "old.jar", sha256: "a".repeat(64), size: 42 }],
          })
          assert.strictEqual(activation.status, 403, activation.text)
          assert.deepStrictEqual(relay.changes, [
            { ...deployment, deleteManaged: false, instanceId: serverId },
          ])
        }),
      60_000
    )
  })
})
