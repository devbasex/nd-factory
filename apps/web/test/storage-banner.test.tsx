import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, machineRow, newWorld } from "../e2e/support/local-server.ts";
import { all, button, link, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 所有PC のストレージの通知の帯と、所有PC（R19）のストレージの欄（docs/nd-factory/detail/storage-notices.md）。はみ出しと押せる大きさは e2e（storage-notices.spec.ts）が見る

const TARGET = {
  destination_id: "dst_01935b4e-7c2a-7d10-8f3e-00000000f201", kind: "web_push", last4: "ab01", fingerprint: "1".repeat(64), state: "active",
  show_details: false, digest: false, digest_hours: [9, 13, 17], created_at: "2026-01-01T00:00:00.000Z",
};
const storage = (stage: string, over: Record<string, unknown> = {}) => ({
  stage, reasons: ["free"], kind: "docker_desktop_mac", free_bytes: 4_500_000_000, total_bytes: 500_000_000_000, forecast_seconds: null,
  top: [{ name: "docker:Images", bytes: 120_000_000_000 }, { name: "outside", bytes: 80_000_000_000 }], measured_at: new Date().toISOString(), ...over,
});
const alert = (level: string) => ({ level, acknowledged_at: null });

function worldOf(machine: Record<string, unknown>, targets: unknown[] = []): LocalWorld {
  const world = newWorld({ machine: machineRow({ name: "acme-pc", ...machine }), replies: { "notification_targets.list": listOf(targets) } });
  // 確認すると、サーバーと同じく確認の時刻を残す
  world.replies["machine_storage_alerts.acknowledge"] = (item: Record<string, unknown>) => {
    const at = new Date().toISOString();
    world.machine["storage_alert"] = { ...(world.machine["storage_alert"] as Record<string, unknown>), acknowledged_at: at };
    return { ok: true, item: { machine_id: item["machine_id"], acknowledged_at: at } };
  };
  return world;
}

const BANNER = '[data-part="storage-banner"]';
const line = (kind: string) => one(`${BANNER} [data-line="${kind}"]`);
const NO_TARGETS = `${BANNER} [data-part="storage-no-targets"]`;

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await openWorld("/me/machines", worldOf({ storage: storage("stop"), storage_alert: alert("stop") }));
  await until(() => void one(BANNER), 50_000);
  await closeApp();
}, 60_000);
afterEach(closeApp);

describe("ストレージの通知の帯", () => {
  it("注意は PC の名前・空き・理由・見込み・できることを出し、確認すると帯から外れる。通知先が無ければ追加を勧める", async () => {
    const world = worldOf({ storage: storage("attention", { reasons: ["free", "forecast"], forecast_seconds: 5 * 3600 }), storage_alert: alert("attention") });
    await openWorld("/", world);
    await settle(() => expect(textOf(one(NO_TARGETS))).toContain("通知先を追加"));
    for (const text of ["acme-pc の空きが少なくなっています", "空き 4.5 GB", "理由: 空きが少ない・このままだと空きがなくなる見込み", "約 5 時間以内に新しい作業が止まる見込みです", "使わない Docker のイメージとコンテナを片付けてください"]) {
      expect(textOf(line("level"))).toContain(text);
    }
    button("閉じる", line("level"));
    await on(() => button("確認した", line("level"))).click();
    await settle(() => expect(all(BANNER)).toEqual([]));
    expect(world.calls.filter((c) => c.name === "machine_storage_alerts.acknowledge").map((c) => c.item)).toEqual([{ machine_id: world.machine["machine_id"] }]);
  });

  it("停止は閉じられず、確認した後も出し続ける。通知先があれば追加を勧めない。「内訳を見る」で、所有PC のストレージの欄を開く", async () => {
    const world = worldOf({ storage: storage("stop", { free_bytes: 1_200_000_000 }), storage_alert: alert("stop") }, [TARGET]);
    await openWorld("/", world);
    await settle(() => expect(textOf(line("level"))).toContain("acme-pc の空きがほとんどないため、新しいセッションと再開を止めました"));
    const buttons = () => all("button", line("level")).map(textOf);
    expect(buttons()).toEqual(["確認した"]);
    await settle(() => expect(world.calls.some((c) => c.name === "notification_targets.list")).toBe(true));
    expect(all(NO_TARGETS)).toEqual([]);
    await on(() => button("確認した", line("level"))).click();
    await settle(() => expect(textOf(line("level"))).toContain("確認済み"));
    expect(buttons()).toEqual([]);

    await on(() => link("内訳を見る", line("level"))).click();
    const part = () => textOf(one('main [data-part="machine-storage"]'));
    await settle(() => expect(part()).toContain("段階: 停止"));
    for (const text of ["空き 1.2 GB / 全体 500 GB", "Docker のイメージ: 120 GB", "nd-factory の外: 80 GB", "使わない Docker のイメージとコンテナを片付けてください"]) expect(part()).toContain(text);
  });

  it("所有PC の内訳は、残りの数と全部を見る場所を出し、残りの数の無い報告では一覧だけを出す（#3688）", async () => {
    const shown = async (over: Record<string, unknown>) => {
      await openWorld("/me/machines", worldOf({ storage: storage("stop", over), storage_alert: alert("stop") }));
      await settle(() => link("内訳を見る", line("level")));
      await on(() => link("内訳を見る", line("level"))).click();
      await settle(() => expect(textOf(one('main [data-part="machine-storage"]'))).toContain("nd-factory の外: 80 GB"));
      const notes = all('main [data-part="machine-storage"] [data-part="remaining"]').map(textOf);
      await closeApp();
      return notes;
    };
    expect(await shown({})).toEqual([]);
    expect(await shown({ top_remaining: 6 })).toEqual([expect.stringMatching(/ほかに 6 件あります。.*~\/\.local\/state\/nd-runtime\/storage\//)]);
  });

  it("連絡が途絶えた PC は、最後の空きと、確かめることを出す", async () => {
    const since = new Date(Date.now() - 20 * 60_000).toISOString();
    await openWorld("/", worldOf({ state: "offline", storage: storage("attention"), storage_alert: alert("attention"), storage_silence: { since, ended_at: null, cause: "unknown", acknowledged_at: null } }));
    await settle(() => expect(textOf(line("silent"))).toContain("acme-pc と連絡が取れません。最後の空きは 4.5 GB でした。"));
    expect(textOf(line("silent"))).toContain("PC の電源と通信と、ディスクの空きを確認してください");
  });
});
