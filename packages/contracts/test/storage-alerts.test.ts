import { describe, expect, it } from "vitest";
import type { StorageAlert } from "../src/rows/local.ts";
import type { StorageNoticeFacts } from "../src/rows/notices.ts";
import { noticeWidth } from "../src/notice-text.ts";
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

  // 文言の出典は docs/nd-factory/detail/storage-notices.md の「知らせの文」
  const sessions = [{ name: "session-1", bytes: 1_000_000_000 }];
  it.each([
    ["attention", 18, "PC の空きが減っています: dev-mac", "使い終わったセッションを削除してください。放っておくと、新しい作業を始められなくなります。空き 18 GB。"],
    ["throttle", 9, "空き不足で同時実行を半減: dev-mac", "使い終わったセッションを削除してください。片付くまで、同時に進む作業は半分です。空き 9.0 GB。"],
    ["stop", 3, "空き不足で新しい作業を停止: dev-mac", "使い終わったセッションを削除してください。片付くまで、新しいセッションと再開が止まります。動いている作業は続きます。空き 3.0 GB。"],
    ["reserve_missing", 1, "空き不足で起動できません: dev-mac", "使い終わったセッションを削除してください。片付くまで、コンテナは起動しません。空き 1.0 GB。"],
    ["silent", 3, "PC と連絡が取れません: dev-mac", "PC の電源と通信と、ディスクの空きを確認してください。つながるまで、作業の様子が分かりません。最後の空きは 3.0 GB でした。"],
    ["was_full", 4, "空き不足で止まっていました: dev-mac", "使い終わったセッションを削除してください。片付けないと、また止まります。空き 4.0 GB。"],
    ["docker_stopped", 4, "Docker が止まっています: dev-mac", "Docker を起動してください。起動するまで、セッションは動きません。"],
  ] as const)("%s: 題に何が起きたかと PC の名前を、本文にすることと止まることを書く", (notice, gb, title, body) => {
    const text = storageNoticeText({ notice, machine_name: "dev-mac", free_bytes: gb * 1_000_000_000, forecast_seconds: null, top: sessions }, "ja");
    expect(text.title).toBe(title);
    // 多く使っているものは、空きの後ろに続く
    expect(text.body.replace("多く使っているもの: セッションのデータ 1.0 GB。", "")).toBe(body);
  });

  it.each([
    ["attention", "Low storage: dev-mac"],
    ["throttle", "Low storage, concurrency halved: dev-mac"],
    ["stop", "Storage full, new work paused: dev-mac"],
    ["reserve_missing", "Storage full, cannot start: dev-mac"],
    ["silent", "PC unreachable: dev-mac"],
    ["was_full", "Storage was full: dev-mac"],
    ["docker_stopped", "Docker is stopped: dev-mac"],
  ] as const)("%s の英語の題", (notice, title) => {
    expect(storageNoticeText({ ...facts, notice, machine_name: "dev-mac" }, "en").title).toBe(title);
  });

  it("空きの後ろに、見込みと、多く使っているものと、載せない残りの数を続ける", () => {
    const given = { ...facts, notice: "attention" as const, top: facts.top.slice(0, 1), top_remaining: 6 };
    expect(storageNoticeText(given, "ja").body).toBe(
      "nd-factory の外のファイルやコンテナを片付けてください。放っておくと、新しい作業を始められなくなります。空き 3.4 GB。約 2 時間以内に新しい作業が止まる見込みです。多く使っているもの: nd-factory の外 210 GB、ほか 6 件。",
    );
    expect(storageNoticeText(given, "en").body).toBe(
      "Clean up files or containers outside nd-factory. If space keeps shrinking, new work cannot start. 3.4 GB free. New work is expected to stop within about 2 hours. Largest: outside nd-factory 210 GB, and 6 more.",
    );
    expect(storageNoticeText({ ...given, top_remaining: 0 }, "ja").body).not.toContain("ほか");
  });

  it.each(["ja", "en"] as const)("%s: どの種類も、題は PC の名前を除いて 40 以内、1 文目は 64 以内で、長い名前は 16 で切り、上限を超えた分は後ろから切る", (language) => {
    for (const notice of ["attention", "throttle", "stop", "reserve_missing", "silent", "was_full", "docker_stopped"] as const) {
      for (const top of [facts.top, sessions, [{ name: "docker:Images", bytes: 1 }]]) {
        const { title, body } = storageNoticeText({ ...facts, notice, top, machine_name: "名".repeat(100), top_remaining: 6 }, language);
        expect(title.endsWith(`: ${"名".repeat(7)}…`)).toBe(true);
        expect(noticeWidth(title.slice(0, title.lastIndexOf(": ")))).toBeLessThanOrEqual(40);
        expect(noticeWidth(language === "ja" ? body.slice(0, body.indexOf("。") + 1) : body.slice(0, body.indexOf(". ") + 1))).toBeLessThanOrEqual(64);
        expect(noticeWidth(body)).toBeLessThanOrEqual(240);
      }
    }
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
    expect(storageNoticeText({ ...facts, forecast_seconds: null, top }, "ja").body).toContain("多く使っているもの: 検証環境のデータ 12 GB、検証環境のイメージとキャッシュなど 3.0 GB。");
    expect(storageNoticeText({ ...facts, forecast_seconds: null, top }, "en").body).toContain("Largest: local environment data 12 GB, local environment images and caches 3.0 GB.");
  });
});
