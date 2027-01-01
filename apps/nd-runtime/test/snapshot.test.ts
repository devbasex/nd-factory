import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunBase } from "../src/run/base.ts";
import type { Link } from "../src/run/link.ts";
import type { Readings } from "../src/run/readings.ts";
import { createSnapshot } from "../src/run/snapshot.ts";
import { readRuntimeStatus } from "../src/status.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-snapshot-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const AT = Date.parse("2027-01-01T00:00:00Z");

/** 送っている・送らない・読めないセッションが、この数ずつあるときの写しを書いて読む */
async function writtenWith({ sending, quiet, rejected }: { sending: number; quiet: number; rejected: number }) {
  const notices = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ containerId: "c0-aaaaaa", sessionId: `${prefix}-${i}`, name: "作業", role: "conductor", transcriptPath: "/nd-relay/a.jsonl" }));
  const base = { deps: { version: "0.1.0" }, dir, log: () => {}, logger: { failed: () => false }, now: () => AT, status: { paused: false } } as unknown as RunBase;
  const link = { limited: null, lastRequestAtMs: null, lastOkAtMs: null, signingFailed: null, lastFailure: null } as unknown as Link;
  const readings = {
    reportedAll: () => notices("sending", sending),
    pendingStatuses: () => [],
    sentStatuses: [],
    containerScan: { containers: [], quiet: notices("quiet", quiet), rejected: notices("rejected", rejected).map((n) => ({ ...n, reason: "read_error", scope: "session" })) },
    collectorState: "running",
    lastPlaces: [],
    placeSeen: new Map(),
  } as unknown as Readings;
  await createSnapshot(base, link, readings, new Date(AT).toISOString())();
  return await readRuntimeStatus(dir);
}

describe("createSnapshot: セッションの上限（#4057）", () => {
  it("上限を超えると 200 件で切り、送っている・送らない・読めないを合わせた残りの数を書く", async () => {
    const written = await writtenWith({ sending: 199, quiet: 2, rejected: 3 });
    expect(written?.sessions).toHaveLength(200);
    expect(written?.sessions_remaining).toBe(4);
  });

  it("ちょうど上限なら、残りの数の項目を書かない", async () => {
    const written = await writtenWith({ sending: 200, quiet: 0, rejected: 0 });
    expect(written?.sessions).toHaveLength(200);
    expect(written).not.toHaveProperty("sessions_remaining");
  });
});
