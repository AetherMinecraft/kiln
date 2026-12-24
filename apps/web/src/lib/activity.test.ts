import type { RelayAuditRecord } from "@workspace/contracts"
import { describe, expect, it } from "vite-plus/test"

import { activityPermissionForAudit } from "@/lib/activity"

describe("activity", () => {
  it("requires delete permission to see a deployment that deleted files", () => {
    const record: RelayAuditRecord = {
      clientId: "hearth",
      details: {
        deletedFiles: 1,
        instanceId: "server-a",
        operation: "instance.files.sync.activate",
      },
      event: "control.mutation",
      id: "audit",
      occurredAt: 1,
      requestId: "request",
    }
    expect(activityPermissionForAudit(record)).toBe("instance.files.delete")
  })
})
