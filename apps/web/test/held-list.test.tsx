import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthzRecord } from "../src/offline/authz.ts";
import { type HeldItem, type HeldStore, type HeldView, visibleFieldsOf } from "../src/offline/held-store.ts";
import { HeldListDialog, type HeldListProps } from "../src/screens/held-list.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 保留の一覧。件の中身は見られる対象にだけ出し、破棄は確認のダイアログで確定したときだけ行う

afterEach(unmountAll);

const settle = () => act(async () => {});

const item = (over: Partial<HeldItem> = {}): HeldItem => ({
  answerTag: "tag-1",
  holdReason: "rejected",
  kind: "confirm",
  body: {
    operation: "approvals.answer",
    targetId: "apr_example",
    projectId: "prj_example",
    input: { answer: "request_changes", reason: "作り物のコメント" },
    idempotencyKey: "key",
    pressedAt: Date.parse("2026-01-02T03:04:00.000Z"),
    pressedFloor: null,
    seq: 1,
    sendStarted: true,
    sentAt: null,
  },
  ...over,
});

const ALLOWED: AuthzRecord = {
  generation: 1,
  allowedProjectIds: ["prj_example"],
  listedSeq: 1,
  mismatchProjectIds: [],
  mismatchSeq: null,
  denied: [],
};

function setup(items: HeldItem[], over: Partial<HeldListProps> & { record?: AuthzRecord | null } = {}) {
  let rows = items;
  const store: HeldStore = {
    list: async () => rows,
    discard: vi.fn(async (tag: string) => {
      rows = rows.filter((r) => r.answerTag !== tag);
      return "deleted" as const;
    }),
  };
  const { record = ALLOWED, ...rest } = over;
  const props: HeldListProps = {
    store,
    quarantined: null,
    open: true,
    read: async () => rows.map((row) => visibleFieldsOf(row, record)),
    authzMark: 0,
    onClose: vi.fn(),
    onChanged: vi.fn(),
    onStale: vi.fn(),
    ...rest,
  };
  const view = render(<HeldListDialog {...props} />);
  return { ...view, props, store };
}

const dialog = (host: HTMLElement) => host.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement | null;

describe("HeldListDialog", () => {
  it("理由・操作の種類・押した時刻と、見られる対象の入力した文を出す", async () => {
    const { host } = setup([item()]);
    await settle();
    expect(host.textContent).toContain("サーバーが受け付けませんでした");
    expect(host.textContent).toContain("承認の依頼に回答する");
    expect(host.querySelector("time")).not.toBeNull();
    expect(host.textContent).toContain("作り物のコメント");
  });

  // フロントから直に送った承認の回答の記録。対象はルートの ID の組の JSON
  const direct = (checked?: NonNullable<HeldItem["body"]>["checked"]): HeldItem =>
    item({
      kind: "direct",
      holdReason: "unknown-result",
      body: {
        ...item().body!,
        targetId: JSON.stringify([["approval_id", "apr_example"], ["project_id", "prj_example"]]),
        input: { answer: "reply", option: "承認する" },
        ...(checked === undefined ? {} : { checked }),
      },
    });
  const places = { projectNames: new Map([["prj_example", "acme-api"]]), projectTeams: new Map([["prj_example", "team_example"]]) };

  it("依頼の題・プロジェクト・種類と、項目の名前つきの送った内容と「対象を開く」を出し、内部の値（reply）を出さない（#1840）", async () => {
    const { host } = setup([direct({ state: "waiting", title: "版上げの PR のマージ", answer: null })], { places });
    await settle();
    expect(host.textContent).toContain("版上げの PR のマージ");
    expect(host.textContent).toContain("acme-api");
    expect(host.textContent).toContain("承認の依頼に回答する");
    expect(host.querySelector('[data-part="held-sent"]')?.textContent).toContain("選んだ選択肢承認する");
    expect(host.textContent).not.toContain("reply");
    expect(host.querySelector('[data-part="held-open"]')?.getAttribute("href")).toBe("/p/prj_example/approvals/apr_example");
    // まだ待っている依頼は、届いていないことを出す
    expect(host.querySelector('[data-part="held-reason"]')?.textContent).toContain("回答は届いていません");
  });

  it("別の回答で確定した依頼は、確定した回答・回答した人を出す。取り下げた依頼はそのことを出す", async () => {
    const answer = { word: "approved", option: null, reason: null, step: null, answered_by_name: "other", answered_at: "2026-12-21T15:50:00.000Z" };
    const { host } = setup([direct({ state: "answered", title: "版上げ", answer }), { ...direct({ state: "withdrawn", title: "版上げ", answer: null }), answerTag: "tag-2" }], { places });
    await settle();
    expect(host.textContent).toContain("別の回答で確定しています");
    expect(host.querySelector('[data-part="held-answered"]')?.textContent).toContain("other");
    expect(host.textContent).toContain("依頼が取り下げられた");
  });

  it("題を読めなければ、その理由と「対象を開く」を出す", async () => {
    const { host } = setup([direct({ state: "unreadable", title: null, answer: null }), { ...direct(), answerTag: "tag-2" }], { places });
    await settle();
    const reasons = [...host.querySelectorAll('[data-part="held-no-title"]')].map((e) => e.textContent);
    expect(reasons).toEqual([expect.stringContaining("依頼を読めなかった"), expect.stringContaining("まだ結果を確認していない")]);
    expect(host.querySelectorAll('[data-part="held-open"]')).toHaveLength(2);
  });

  it("見る権限を確かめられない記録は、確かめ直した題・回答・開く口を出さない", async () => {
    const answer = { word: "approved", option: null, reason: null, step: null, answered_by_name: "other", answered_at: "2026-12-21T15:50:00.000Z" };
    const { host } = setup([direct({ state: "answered", title: "秘密の題", answer })], { places, record: null });
    await settle();
    expect(host.textContent).not.toContain("秘密の題");
    expect(host.textContent).not.toContain("other");
    expect(host.querySelector('[data-part="held-open"]')).toBeNull();
    expect(host.textContent).not.toContain("acme-api");
  });

  it("開いたときに確かめ直し、終わったら読み直す", async () => {
    let rows = [direct()];
    const recheck = vi.fn(async () => {
      rows = [];
    });
    const { host } = setup([], { recheck, places, read: async () => rows.map((row) => visibleFieldsOf(row, ALLOWED)) });
    await settle();
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".nd-held-item")).toBeNull();
  });

  it("見る権限を確かめられない件は、入力した文を出さずに理由を出す", async () => {
    const { host } = setup([item()], { record: null });
    await settle();
    expect(host.textContent).not.toContain("作り物のコメント");
    expect(host.textContent).not.toContain("apr_example");
    expect(host.textContent).toContain("内容は表示しません");
  });

  it("復号できない件は「内容を読めません」と区分を出す", async () => {
    const { host } = setup([item({ body: null, holdReason: "unreadable" })]);
    await settle();
    expect(host.textContent).toContain("内容を読めません");
    expect(host.textContent).toContain("確定待ち");
  });

  it("確認のダイアログを閉じただけでは残り、確定すると消える", async () => {
    const { host, props, store } = setup([item()]);
    await settle();
    click(buttonNamed(host, "破棄する"));
    expect(dialog(host)?.textContent).toContain("破棄すると元に戻せません");
    click(buttonNamed(dialog(host)!, "キャンセル"));
    expect(store.discard).not.toHaveBeenCalled();

    click(buttonNamed(host, "破棄する"));
    click(buttonNamed(dialog(host)!, "破棄する"));
    await settle();
    expect(store.discard).toHaveBeenCalledWith("tag-1");
    expect(props.onChanged).toHaveBeenCalled();
    expect(host.textContent).not.toContain("作り物のコメント");
  });

  it("破棄に失敗したらエラーを出し、件は残る", async () => {
    const { host, store } = setup([item()]);
    await settle();
    vi.mocked(store.discard).mockRejectedValueOnce(new Error("abort"));
    click(buttonNamed(host, "破棄する"));
    click(buttonNamed(dialog(host)!, "破棄する"));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("破棄できませんでした");
    expect(host.textContent).toContain("作り物のコメント");
  });

  it("隔離の読めない件は、隔離の破棄へ渡す。stale なら閉じて起動の照合からやり直す", async () => {
    const discard = vi.fn(async () => "stale" as const);
    const { host, props } = setup([], { quarantined: { items: [{ answerTag: "q-1", kind: "queued" }], discard } });
    await settle();
    expect(host.textContent).toContain("内容を読めません");
    expect(host.textContent).toContain("オフラインで保存した操作");
    click(buttonNamed(host, "破棄する"));
    click(buttonNamed(dialog(host)!, "破棄する"));
    await settle();
    expect(discard).toHaveBeenCalledWith("q-1");
    expect(props.onClose).toHaveBeenCalled();
    expect(props.onStale).toHaveBeenCalled();
  });

  it("通常の件の破棄がセッションの照合で stale なら、閉じて起動の照合からやり直す", async () => {
    const { host, props, store } = setup([item()]);
    await settle();
    vi.mocked(store.discard).mockResolvedValueOnce("stale");
    click(buttonNamed(host, "破棄する"));
    click(buttonNamed(dialog(host)!, "破棄する"));
    await settle();
    expect(props.onClose).toHaveBeenCalled();
    expect(props.onStale).toHaveBeenCalled();
    expect(host.textContent).not.toContain("作り物のコメント");
  });

  it("読み出しが stale なら中身を出さず、閉じて起動の照合からやり直す", async () => {
    const { host, props } = setup([item()], { read: async () => "stale" });
    await settle();
    expect(host.textContent).not.toContain("作り物のコメント");
    expect(props.onClose).toHaveBeenCalled();
    expect(props.onStale).toHaveBeenCalled();
  });

  it("記録が書き換わったら、読み直しの結果を待たずに表示済みの中身を隠す", async () => {
    const shown = [visibleFieldsOf(item(), ALLOWED)];
    let answer: (views: HeldView[]) => void = () => {};
    const read = vi.fn(async (): Promise<HeldView[] | "stale"> => shown);
    const { host, props, rerender } = setup([item()], { read });
    await settle();
    expect(host.textContent).toContain("作り物のコメント");
    read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    rerender(<HeldListDialog {...props} authzMark={1} />);
    expect(host.textContent).not.toContain("作り物のコメント");
    expect(host.textContent).toContain("内容は表示しません");
    await act(async () => answer([visibleFieldsOf(item(), null)]));
    expect(host.textContent).not.toContain("作り物のコメント");
  });

  it("記録が書き換わる前に始めた読み出しの結果は、書き換わった後に届いても中身を出さない", async () => {
    let answer: (views: HeldView[]) => void = () => {};
    const read = vi.fn(async (): Promise<HeldView[] | "stale"> => [visibleFieldsOf(item(), ALLOWED)]);
    const { host, props, rerender } = setup([item()], { read });
    await settle();
    expect(host.textContent).toContain("作り物のコメント");
    // 新しい世代で始めた読み出しは返らないまま、表示を確かめる
    read.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    rerender(<HeldListDialog {...props} authzMark={1} />);
    expect(host.textContent).not.toContain("作り物のコメント");
    // 新しい世代で許された結果が届けば、中身を出す
    await act(async () => answer([visibleFieldsOf(item(), ALLOWED)]));
    expect(host.textContent).toContain("作り物のコメント");
  });

  it("閉じていれば何も出さず、閉じるボタンで onClose を呼ぶ", async () => {
    expect(setup([item()], { open: false }).host.textContent).toBe("");
    const { host, props } = setup([item()]);
    await settle();
    click(buttonNamed(host, "閉じる"));
    expect(props.onClose).toHaveBeenCalled();
  });
});
