import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { DecisionOutline } from "../src/screens/shared/decision-outline.tsx";
import { DesignImageContext, type DesignImageLoader, type DesignRow, type KnownDesign } from "../src/screens/shared/design-material.tsx";
import { render, unmountAll, until } from "./support/render.tsx";

// 設計・リリース承認の、Issue ごとの設計書とモック（#3096）

const APPROVALS = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((sample) => sample.item);
const RELEASE = APPROVALS.find((a) => a.gate === "release" && a.relay === null)!;
const ROWS = RELEASE.material!.designs!;
const UNSEEN = ROWS[0] as KnownDesign;
const CHANGED = ROWS[1] as KnownDesign;

const withRows = (designs: DesignRow[] | undefined, over: Partial<Approval> = {}): Approval => ({ ...RELEASE, material: { ...RELEASE.material!, designs }, ...over });
const show = (approval: Approval, load: DesignImageLoader = async () => new Blob(["x"], { type: "image/png" })) =>
  render(
    <DesignImageContext value={load}>
      <DecisionOutline approval={approval} />
    </DesignImageContext>,
  ).host;
const states = (host: HTMLElement) => [...host.querySelectorAll<HTMLDetailsElement>("[data-design]")].map((e) => [e.dataset["issue"], e.dataset["design"], e.open]);
const only = (row: DesignRow) => show(withRows([row])).querySelector("details")!;
const opened = (details: HTMLDetailsElement): Promise<void> => {
  details.open = true;
  return until(() => expect(details.children.length).toBeGreaterThan(1));
};

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} }));
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe("設計・リリース承認の、Issue ごとの設計書とモック（#3096）", () => {
  it("まだ見ていない設計のある Issue と、承認の後に変わった Issue だけを初めから開き、要点に件数を出す", () => {
    const host = show(RELEASE);
    expect(states(host)).toEqual([
      ["issue:34", "unseen", true],
      ["issue:30", "changed", true],
      ["issue:28", "same", false],
      ["issue:40", "none", false],
      ["issue:42", "unavailable", false],
    ]);
    expect(host.querySelector('[data-outline="points"] li')?.textContent).toBe("入る Issue 5 件のうち 2 件に、確認する設計があります");
    expect(host.querySelector('[data-outline="decide"]')?.textContent).toContain("この設計と中身で");
  });

  it("承認の後に変わった設計書は差分で、画像は承認したときと今を、それぞれの版から並べる。変わっていない章とモックは出さない", async () => {
    const load = vi.fn<DesignImageLoader>(async () => new Blob(["x"], { type: "image/png" }));
    const host = show(withRows([CHANGED]), load);
    await until(() => expect(host.querySelectorAll('[data-mock="shown"]')).toHaveLength(2));
    expect([...host.querySelectorAll("[data-diff] .nd-diff-line")].map((e) => (e as HTMLElement).dataset["kind"])).toEqual(["hunk", "del", "add"]);
    expect(load.mock.calls.map(([item]) => [item.commit, item.pull_request, item.path])).toEqual([
      [CHANGED.approved!.commit, 31, "docs/mock/csv-pc.png"],
      ["0a1b2c3d".repeat(5), 37, "docs/mock/csv-pc.png"],
    ]);
    expect(host.querySelector("[data-designs]")).toBeNull();
  });

  it("承認の後に足した画像は今だけ、消した画像は承認したときだけを出す", async () => {
    const image = CHANGED.changes[1]!;
    for (const [change, label] of [[{ ...image, diff: "new file mode 100644\nBinary files /dev/null and b/x differ" }, "今の画像"], [{ ...image, removed: true }, "承認したときの画像"]] as const) {
      const host = show(withRows([{ ...CHANGED, changes: [change] }]));
      await until(() => expect([...host.querySelectorAll('[data-mock="shown"]')].map((e) => e.textContent)).toEqual([label]));
    }
  });

  it("承認の後に変わった所が無ければ、無いことを出す", async () => {
    for (const row of [ROWS[2]!, { ...CHANGED, changes: [] }]) {
      const details = only(row);
      expect(details.dataset["design"]).toBe("same");
      await opened(details);
      expect(details.textContent).toContain("承認した設計から変わった所はありません");
    }
  });

  it("取得できなかった Issue を、見るものが無い Issue・承認した設計のままの Issue と見分ける", async () => {
    const failed = only(ROWS[4]!);
    expect(failed.querySelector("summary")?.textContent).toContain("取得できませんでした");
    await opened(failed);
    expect(failed.textContent).toContain("設計書とモックを整えた記録が無い");
    // 承認を済ませた Issue で取得できなくても、承認した設計のままとは出さない
    expect(only({ ...ROWS[4]!, approved: CHANGED.approved } as DesignRow).dataset["design"]).toBe("unavailable");
    const none = only(ROWS[3]!);
    expect(none.querySelector("summary")?.textContent).toContain("見るものなし");
    await opened(none);
    expect(none.textContent).toContain("変更はありません: 設計書に書いてある動きへ戻す直しのため");
  });

  it("設計だけの Pull Request と実装の Pull Request が同じ Issue なら 1 件にまとめ、Issue の分からない Pull Request は分ける", () => {
    const about = { state: "none", title: null, detail: "設計の承認で確かめる" } as const;
    const host = show(withRows([{ ...about, issue: 30, pr: 31 }, CHANGED, { ...about, issue: null, pr: 50 }]));
    expect(states(host)).toEqual([["issue:30", "changed", true], ["pr:50", "none", false]]);
    expect(host.querySelector("summary")?.textContent).toContain("#30 請求の CSV に月の列を足す");
  });

  it("項目の無い前の版の NDF では「対応していません」と出し、件数と Issue の直しの書き方は出さない", () => {
    for (const gate of ["release", "release_pull", "merge"] as const) {
      const host = show(withRows(undefined, { gate }));
      expect(host.querySelector('[data-part="issue-designs"] [data-told]')?.textContent).toBe("このバージョンの NDF は対応していません");
      expect(host.textContent).not.toContain("確認する設計");
      expect(host.textContent).not.toContain("#41");
    }
  });

  it("却下の説明に、Issue を直してからもう一度承認を求める書き方を出し、例の番号をリンクにしない。Issue ごとのマージの承認では出さない", () => {
    const options = show(RELEASE).querySelector('[data-outline="options"]')!;
    expect(options.textContent).toContain("「#41: 直す所」と書くと");
    expect(options.querySelector("a")).toBeNull();
    expect(show(withRows([UNSEEN], { gate: "merge" })).textContent).not.toContain("#41");
  });

  it("要求の承認と設計の承認には出さない", () => {
    for (const gate of ["requirement", "design"] as const) expect(show(withRows([UNSEEN], { gate })).querySelector('[data-part="issue-designs"]')).toBeNull();
  });
});
