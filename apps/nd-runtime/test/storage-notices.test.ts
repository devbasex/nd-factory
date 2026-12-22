import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineStorage, OsNoticeResult } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStorageNotifier, type StorageFacts } from "../src/storage-notices.ts";

// PC の側のストレージの通知（#1763。docs/nd-factory/disk-space.md の「知らせ方」「PC の OS の通知」）。
// サーバーにも通知先にも頼らずに、段階の出し方どおり OS の通知に出し、出した結果を出来事に残す

const MIN = 60_000;
const T0 = Date.parse("2026-12-21T00:00:00.000Z");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-notices-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const report = (stage: MachineStorage["stage"]): MachineStorage => ({
  stage,
  reasons: ["free"],
  kind: "docker_engine_linux",
  free_bytes: 3_400_000_000,
  total_bytes: 500_000_000_000,
  forecast_seconds: null,
  top: [{ name: "docker:Images", bytes: 40_000_000_000 }],
  measured_at: new Date(T0).toISOString(),
});
const facts = (stage: MachineStorage["stage"] | null, over: Partial<StorageFacts> = {}): StorageFacts => ({ stage, reserveMissing: false, dockerStopped: false, dockerSettingsBlocked: false, report: stage === null ? null : report(stage), ...over });

function setup(result: OsNoticeResult | null = "shown") {
  let clock = T0;
  const shown: { title: string; body: string }[] = [];
  const notes: unknown[] = [];
  const make = () =>
    createStorageNotifier({
      dir: root,
      now: () => clock,
      show: result === null ? null : async (title, body) => (shown.push({ title, body }), result),
      note: async (line) => void notes.push(line),
      hostname: () => "acme-host",
      logger: { info: () => undefined, warn: () => undefined },
    });
  return { shown, notes, make, at: (ms: number) => (clock = T0 + ms) };
}

describe("PC の OS の通知", () => {
  it("サーバーに届かなくても、注意は 1 回だけ、停止は確認されるまで 30 分ごとに出し、出したことを出来事に残す", async () => {
    const s = setup();
    const notifier = s.make();
    await notifier.tick(facts("attention"));
    s.at(10 * MIN);
    await notifier.tick(facts("attention"));
    expect(s.shown.map((n) => n.body.split("。")[0])).toEqual(["空きが少なくなっています"]);
    s.at(11 * MIN);
    await notifier.tick(facts("stop"));
    s.at(40 * MIN);
    await notifier.tick(facts("stop"));
    s.at(41 * MIN);
    await notifier.tick(facts("stop"));
    expect(s.shown).toHaveLength(3);
    expect(s.shown[1]).toEqual({ title: "acme-host のストレージ", body: expect.stringContaining("空き 3.4 GB") });
    expect(s.notes).toEqual([
      { type: "os_notice", at: new Date(T0).toISOString(), notice: "attention", result: "shown" },
      { type: "os_notice", at: new Date(T0 + 11 * MIN).toISOString(), notice: "stop", result: "shown" },
      { type: "os_notice", at: new Date(T0 + 41 * MIN).toISOString(), notice: "stop", result: "shown" },
    ]);
  });

  it("macOS の許可の待ちは、起き直しても 1 回だけ出し、許可された後にまた待てば出す（#1907）", async () => {
    const s = setup();
    await s.make().tick(facts("normal", { dockerSettingsBlocked: true }));
    const restarted = s.make();
    // 起き直した直後は、まだ分からない
    for (const dockerSettingsBlocked of [null, true]) await restarted.tick(facts("normal", { dockerSettingsBlocked }));
    expect(s.shown).toEqual([{ title: "acme-host で「許可」を押してください", body: expect.stringContaining("ほかのアプリのデータ") }]);
    for (const dockerSettingsBlocked of [false, true]) await restarted.tick(facts("normal", { dockerSettingsBlocked }));
    expect(s.shown).toHaveLength(2);
  });

  it("持ち主がサービスで確認したら繰り返さず、段階が上がればまた出す", async () => {
    const s = setup();
    const notifier = s.make();
    await notifier.tick(facts("throttle"));
    await notifier.acknowledged("throttle");
    s.at(4 * 60 * MIN);
    await notifier.tick(facts("throttle"));
    expect(s.shown).toHaveLength(1);
    await notifier.tick(facts("stop"));
    expect(s.shown).toHaveLength(2);
  });

  it("Docker が止まったら、止まった間に 1 回だけ出す", async () => {
    const s = setup();
    const notifier = s.make();
    await notifier.tick(facts(null, { dockerStopped: true }));
    await notifier.tick(facts(null, { dockerStopped: true }));
    expect(s.shown.map((n) => n.body)).toEqual(["Docker が止まっています。セッションは動きません。Docker を起動してください。"]);
    await notifier.tick(facts(null));
    await notifier.tick(facts(null, { dockerStopped: true }));
    expect(s.shown).toHaveLength(2);
  });

  it("予備タンクが無ければ、段階が平常でも出す", async () => {
    const s = setup();
    await s.make().tick(facts("normal", { reserveMissing: true }));
    expect(s.shown[0]?.body).toContain("空き容量を確保できないため");
  });

  it("出す方法が無ければ出せなかったと残し、知らせたことは覚えて繰り返さない", async () => {
    const s = setup(null);
    const notifier = s.make();
    await notifier.tick(facts("attention"));
    await notifier.tick(facts("attention"));
    expect(s.notes).toEqual([expect.objectContaining({ notice: "attention", result: "unavailable" })]);
  });

  it("サーバーから受けた持ち主の言語とマシンの名前で出し、起こし直しても覚えている", async () => {
    const s = setup();
    const notifier = s.make();
    await notifier.tick(facts(null));
    expect(notifier.wantsOwner()).toBe(true);
    await notifier.owner({ language: "en", machine_name: "acme-studio" });
    expect(notifier.wantsOwner()).toBe(false);
    const again = s.make();
    await again.tick(facts("attention"));
    expect(s.shown[0]?.title).toBe("Storage on acme-studio");
    expect(JSON.parse(await readFile(join(root, "storage", "alert.json"), "utf8"))).toMatchObject({ language: "en", machine_name: "acme-studio", alert: { level: "attention" } });
  });

  it("まだ測っていなければ、知らせを動かさない", async () => {
    const s = setup();
    await s.make().tick(facts(null));
    expect(s.shown).toEqual([]);
  });
});
