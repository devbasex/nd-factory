import { createHash } from "node:crypto";
import type { Db } from "@nd-factory/core/db";
import { appendAudit } from "@nd-factory/core/audit";
import { newId } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { markViewed, ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { markQueueViewed } from "../../src/modules/local/queue-views.ts";
import { touchReadMark } from "../../src/modules/local/reads.ts";
import { queuesHeartbeat } from "../../src/modules/local/session-containers/queues.ts";
import { sessionHandoffsCreate } from "../../src/modules/local/session-handoffs.ts";
import { human, MCH, OWNER, SES, world } from "./world.ts";

// 1 行だけの書き込みは、2 倍の費用がかかるトランザクションにしない（docs/nd-factory/detail/cost.md の「書き込みの量」、#3522）

type World = ReturnType<typeof world>;
type Write = (db: Db, w: World) => Promise<unknown>;

const BODY = "# 引継ぎ";
const HANDOFF = { repository: "acme/web", name: "organizer-acme", purpose: "続き", written_at: "2026-12-10T03:00:00.000Z", body: BODY, sha256: createHash("sha256").update(BODY).digest("hex") };
const QUEUE = { status_version: "1", state: "running" as const, concurrency: 1, running: 0, items: [], runs: [] };
const READING = { place: "pc", ndf_version: "12.4.2", definitions_digest: null, values: [], unknown: [], problem: null, read_at: "2026-12-10T00:00:00.000Z" };

const WRITES: readonly (readonly [string, "local" | "audit", string, Write])[] = [
  ["キュー", "local", "QUEUE#", (db, w) => queuesHeartbeat(db, MCH, [{ session_id: SES, queue: QUEUE }], w.now.ms)],
  ["詳細を開いている実行", "local", "QUEUE_VIEW", (db, w) => markQueueViewed(db, MCH, SES, { repo: "web", issue: 1 }, w.now.ms)],
  ["ndf設定の写し", "local", "NDF_VALUES#", (db, w) => ndfSettingReportsCreate(db, { machine_id: MCH, places: [] }, { reading: READING }, w.now.ms)],
  ["ndf設定で見ている場所", "local", "NDF_VIEW", (db, w) => markViewed({}, db, OWNER, MCH, "pc", w.now.ms)],
  ["最終閲覧時刻", "local", "LOCAL_READ", (db, w) => touchReadMark({}, db, OWNER, w.now.ms)],
  ["引継ぎ文書の写し", "local", "HANDOFF#", (db, w) => sessionHandoffsCreate(db, MCH, { session_id: SES, handoffs: [HANDOFF] }, w.now.ms)],
  [
    "単独で書く操作の記録",
    "audit",
    "",
    (db, w) => {
      const actor = { principal: human(OWNER), mcpClientName: null };
      return appendAudit(db, { auditId: newId("aud", w.clock), requestId: "req-1", at: w.clock.iso(), actor, channel: "api", operation: "teams.get", projectId: null, itemIndex: null, targetIds: {}, result: { outcome: "ok", status: 200, reasons: [] } }, null, w.clock);
    },
  ],
];

describe("1 行だけの書き込み", () => {
  it.each(WRITES)("%sは、トランザクションを使わずに 1 行を書く", async (_name, table, prefix, write) => {
    const w = world();
    w.session({ session_id: SES });
    const rows = () => w.table.rows(table).filter((row) => String(row["sk"]).startsWith(prefix)).length;
    const before = rows();
    await write({ ...w.db, transactWrite: () => Promise.reject(new Error("トランザクションを使った")) }, w);
    expect(rows() - before).toBe(1);
  });
});
