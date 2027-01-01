import { describe, expect, it } from "vitest";
import type { StorageAlert } from "../src/rows/local.ts";
import type { StorageNoticeFacts } from "../src/rows/notices.ts";
import { acknowledgeStorageAlert, nextStorageAlert, storageActionOf, storageAlertLevelOf, storageNoticeText, storageNoticeTop } from "../src/storage-alerts.ts";

// 所有PC のストレージの通知の決まり（docs/nd-factory/disk-space.md の「知らせ方」）。サーバーと nd ランタイムが同じ関数を使う

const T0 = Date.parse("2026-12-21T00:00:00.000Z");
const MIN = 60_000;

// 段階の並びを 1 分ごとに流し、知らせた回の時刻（T0 からの分）を返す
function run(levels: readonly (StorageAlert["level"] | null)[], acknowledgeAt: number | null = null): number[] {
  let alert: StorageAlert | null = null;
  const notified: number[] = [];
  levels.forEach((level, minute) => {
    const next = nextStorageAlert(alert, level, T0 + minute * MIN);
    if (next.notify) notified.push(minute);
    alert = next.alert;
    if (minute === acknowledgeAt && alert !== null) alert = acknowledgeStorageAlert(alert, alert.level, T0 + minute * MIN);
  });
  return notified;
}

describe("nextStorageAlert", () => {
  it("注意は 1 回だけ知らせる", () => {
    expect(run(Array(600).fill("attention"))).toEqual([0]);
  });

  it("抑制は 3 時間ごと、停止と予備タンクが無いは 30 分ごとに、確認されるまで繰り返す", () => {
    expect(run(Array(400).fill("throttle"))).toEqual([0, 180, 360]);
    expect(run(Array(70).fill("stop"))).toEqual([0, 30, 60]);
    expect(run(Array(70).fill("reserve_missing"))).toEqual([0, 30, 60]);
  });

  it("確認されたら繰り返さず、段階が上がればまた知らせる", () => {
    expect(run([...Array(100).fill("throttle"), ...Array(100).fill("stop")], 10)).toEqual([0, 100, 130, 160, 190]);
    expect(run(Array(100).fill("stop"), 5)).toEqual([0]);
  });

  it("境目で行き来しても、同じ段階を続けて知らせない", () => {
    const flapping = Array.from({ length: 60 }, (_, k): StorageAlert["level"] => (k % 2 === 0 ? "attention" : "throttle"));
    expect(run(flapping)).toEqual([0, 1]);
    // 平常へ短く戻って注意に戻っても、まとめは続く
    expect(run(["attention", null, null, "attention", null, "attention"])).toEqual([0]);
  });

  it("平常に 1 時間とどまるとまとめを終え、次の満杯ではまた知らせる", () => {
    expect(run(["attention", ...Array(61).fill(null), "attention"])).toEqual([0, 62]);
    expect(run(["attention", ...Array(60).fill(null), "attention"])).toEqual([0]);
  });

  it("平常の間は知らせず、記録も持たない", () => {
    expect(nextStorageAlert(null, null, T0)).toEqual({ alert: null, notify: false });
  });
});

describe("storageAlertLevelOf", () => {
  it("予備タンクが無ければ段階によらず予備タンクが無い、平常は知らせない", () => {
    expect(storageAlertLevelOf("normal", true)).toBe("reserve_missing");
    expect(storageAlertLevelOf("normal", false)).toBeNull();
    expect(storageAlertLevelOf(null, false)).toBeNull();
    expect(storageAlertLevelOf("stop", false)).toBe("stop");
  });
});

describe("storageActionOf", () => {
  it("内訳と段階から、利用者にできることを 1 つ選ぶ", () => {
    expect(storageActionOf("docker_stopped", [])).toBe("start_docker");
    expect(storageActionOf("silent", [])).toBe("check_pc");
    expect(storageActionOf("stop", [{ name: "outside" }, { name: "docker:Images" }])).toBe("clean_outside");
    expect(storageActionOf("stop", [{ name: "docker:Images" }, { name: "nd:volumes" }])).toBe("delete_sessions");
    expect(storageActionOf("throttle", [{ name: "docker:Build Cache" }, { name: "docker:Images" }])).toBe("clean_docker");
  });
});

describe("storageNoticeText", () => {
  const facts: StorageNoticeFacts = { notice: "stop", machine_name: "acme-pc", free_bytes: 3_400_000_000, forecast_seconds: 5_400, top: [{ name: "outside", bytes: 210_000_000_000 }, { name: "docker:Images", bytes: 40_000_000_000 }, { name: "session-1", bytes: 1_000_000_000 }] };

  // 文の中身は disk-space.md の「知らせ方」（PC の名前・空き・見込み・上位 3 つ・nd-factory がしたこと・利用者にできること 1 つ）
  it("PC の名前を題にし、空き・見込み・多く使っているもの・したこと・できることを本文に書く", () => {
    expect(storageNoticeText(facts, "ja")).toEqual({
      title: "acme-pc のストレージ",
      body: "空きがほとんどないため、新しいセッションと再開を止めました。動いている作業は続けます。空き 3.4 GB。約 2 時間以内に新しい作業が止まる見込みです。多く使っているもの: nd-factory の外 210 GB、Docker のイメージ 40 GB、セッションのデータ 1.0 GB。nd-factory の外のファイルやコンテナを片付けてください。",
    });
    expect(storageNoticeText(facts, "en").body).toBe(
      "Almost no free space is left, so new and resumed sessions are on hold. Running work continues. 3.4 GB free. New work is expected to stop within about 2 hours. Largest: outside nd-factory 210 GB, Docker images 40 GB, session data 1.0 GB. Clean up files or containers outside nd-factory.",
    );
  });

  it("載せない残りがあれば、残りの数と、内訳の全部を見る場所を書く（#3688）", () => {
    const ja = storageNoticeText({ ...facts, top_remaining: 6 }, "ja").body;
    expect(ja).toContain("セッションのデータ 1.0 GB、ほか 6 件。");
    expect(ja.endsWith("内訳の全部は、PC の ~/.local/state/nd-runtime/storage/（macOS は ~/Library/Application Support/nd-runtime/storage/）にある最新の記録の breakdown の行で見られます。")).toBe(true);
    const en = storageNoticeText({ ...facts, top_remaining: 6 }, "en").body;
    expect(en).toContain("session data 1.0 GB, and 6 more. ");
    expect(en).toContain("For the full breakdown, see");
    expect(storageNoticeText({ ...facts, top_remaining: 0 }, "ja")).toEqual(storageNoticeText(facts, "ja"));
  });

  it("通知の残りの数は、報告で切った数と通知で切った数の和で、残りの数の無い報告からは数えない（#3688）", () => {
    const top = ["a", "b", "c", "d", "e"].map((name) => ({ name, bytes: 1 }));
    expect(storageNoticeTop({ top, top_remaining: 7 })).toEqual({ top: top.slice(0, 3), top_remaining: 9 });
    expect(storageNoticeTop({ top, top_remaining: 0 })).toEqual({ top: top.slice(0, 3), top_remaining: 2 });
    expect(storageNoticeTop({ top })).toEqual({ top: top.slice(0, 3) });
    expect(storageNoticeTop(null)).toEqual({ top: [] });
  });

  it("検証環境は、データと作り直せるものを分けて書き、検証環境の名前は出さない", () => {
    const top = [{ name: "local_env:shop:data", bytes: 12_000_000_000 }, { name: "local_env:shop:rebuildable", bytes: 3_000_000_000 }];
    expect(storageNoticeText({ ...facts, top }, "ja").body).toContain("多く使っているもの: 検証環境のデータ 12 GB、検証環境のイメージとキャッシュなど 3.0 GB。");
    expect(storageNoticeText({ ...facts, top }, "en").body).toContain("Largest: local environment data 12 GB, local environment images and caches 3.0 GB.");
  });

  it("途絶えの知らせは原因を言い切らず、最後に受けた空きだけを書く", () => {
    const body = storageNoticeText({ ...facts, notice: "silent" }, "ja").body;
    expect(body).toBe("PC と連絡が取れません。最後の空きは 3.4 GB でした。通信の切断か、ストレージ不足で止まったおそれがあります。PC の電源と通信と、ディスクの空きを確認してください。");
  });
});
