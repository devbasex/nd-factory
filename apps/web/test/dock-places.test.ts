import { describe, expect, it } from "vitest";
import { type DockPanelId, isDetailPanelId, isSessionFilesId } from "../src/ui/panels.ts";
import { BY_FOCUS, dockPlace, type DockPlaces, lastDetail, lastDetailTab, NO_PLACES, openDetails, openDocks, placeAt, restored, shownRun, sideListPlace, withoutSession } from "../src/screens/frame/dock-places.ts";

// 会話の横のパネルが、それぞれどの場所を出しているか（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」）
const A = "/m/mch_1/c/dev-0/sessions/organizer-1";
const B = "/m/mch_1/c/dev-0/sessions/organizer-2";
const RUN = "?panel=run&repo=acme-app&issue=5";
const RUN_ID = "run:dev-0/acme-app/%235" as const;
const at = (path: string, state: unknown = null) => {
  const [pathname, search] = path.split("?") as [string, string?];
  return { pathname, search: search === undefined ? "" : `?${search}`, state, key: path };
};
const visit = (...paths: string[]): DockPlaces => paths.reduce((places, path) => placeAt(places, at(path)), NO_PLACES);
const shown = (places: DockPlaces, id: DockPanelId) => {
  const place = dockPlace(places, id);
  return place === null ? null : `${place.pathname}${place.search}`;
};

describe("シナリオ", () => {
  const open = placeAt(NO_PLACES, at(`${A}?panel=scenarios`));

  it("ほかの会話へ移るとその会話に合わせ、進捗と開いている実行の詳細はそのまま残す", () => {
    const places = placeAt(placeAt(open, at(`${A}${RUN}`)), at(B));
    expect(shown(places, "scenarios")).toBe(`${B}?panel=scenarios`);
    expect(shown(places, RUN_ID)).toBe(`${A}${RUN}`);
  });

  it("進捗を固定していても、今の会話に合わせる", () => {
    const places = placeAt({ ...open, progress: at(`${A}?panel=queue`), pinned: true }, at(B));
    expect([shown(places, "progress"), shown(places, "scenarios")]).toEqual([`${A}?panel=queue`, `${B}?panel=scenarios`]);
  });

  it("会話を閉じたら、代わりに見る会話に合わせ、無ければ閉じる", () => {
    expect(shown(withoutSession(open, A, B), "scenarios")).toBe(`${B}?panel=scenarios`);
    expect(shown(withoutSession(open, A, null), "scenarios")).toBeNull();
  });
});

describe("URL が指すパネル", () => {
  it.each([
    [`${A}?panel=queue`, "progress"],
    [`${A}?panel=run&repo=acme-app&issue=5`, "run:dev-0/acme-app/%235"],
    [`${A}?panel=talk&talk=t1&repo=acme-app&issue=5`, "run:dev-0/acme-app/%235"],
    [`${A}?panel=run&repo=-&name=minor`, "run:dev-0/-/minor"],
    [`${A}?panel=talk&talk=t2`, "run:dev-0//talk%3At2"],
    [`${A}?panel=test&repo=acme%2Fweb&item=t-1`, "test:dev-0/acme%2Fweb/t-1"],
    [`${A}?panel=test&repo=acme%2Fapi&item=t-1`, "test:dev-0/acme%2Fapi/t-1"],
    [`${A}?panel=test&item=t-1`, "test:dev-0//t-1"],
    [`${A}?panel=approval&id=acme-app/1`, "waiting:approval:acme-app/1"],
    [`${A}?panel=question&id=q1`, "waiting:approval:q1"],
    [`${A}?panel=verification&id=v1`, "waiting:approval:v1"],
    ["/approvals", null],
    ["/approvals?item=approval%3Aa1", "waiting:approval:a1"],
    ["/p/prj_1/approvals/a1", "waiting:approval:a1"],
    [`${A}?panel=editor`, "files:dev-0"],
    [A, null],
    ["/settings", null],
  ] as const)("%s は %s", (path, kind) => {
    const places = visit(path);
    expect(places.url).toBe(kind);
    // 会話の資料と R6 は、承認待ちの詳細の場所にそろう
    if (kind !== null && !isSessionFilesId(kind)) expect(shown(places, kind)).toBe(isDetailPanelId(kind) ? `/approvals?${new URLSearchParams({ item: kind.slice("waiting:".length) })}` : path);
  });

  it("承認待ちの一覧を開いても、見ている会話と進捗は残る", () => {
    const places = visit(`${A}?panel=queue`, "/approvals");
    expect(places.talk).toBe(A);
    expect(shown(places, "progress")).toBe(`${A}?panel=queue`);
  });
});

describe("進捗の「合わせる」と「固定」", () => {
  it("固定していなければ、フォーカスした会話の進捗になる", () => {
    expect(shown(visit(`${A}?panel=queue`, B), "progress")).toBe(`${B}?panel=queue`);
  });

  it("固定していれば、ほかの会話へ移っても変わらない。固定した進捗の中を進んでも、見ている会話は替わらない", () => {
    const pinned = { ...visit(`${A}?panel=queue`), pinned: true };
    const moved = placeAt(pinned, at(B));
    expect(shown(moved, "progress")).toBe(`${A}?panel=queue`);
    // 固定した進捗から実行の詳細を開いても、見ている会話も固定も替わらない
    const run = placeAt(moved, at(`${A}${RUN}`));
    expect([run.talk, run.pinned, shown(run, "progress"), shown(run, RUN_ID)]).toEqual([B, true, `${A}?panel=queue`, `${A}${RUN}`]);
  });

  it("固定と違うセッションの進捗を開いたら、固定を外してそのセッションに替える", () => {
    const places = placeAt({ ...visit(`${A}?panel=queue`), pinned: true }, at(`${B}?panel=queue`));
    expect([places.pinned, shown(places, "progress")]).toEqual([false, `${B}?panel=queue`]);
  });

  it("進捗を閉じていれば、会話を替えても開かない", () => {
    expect(visit(A, B).progress).toBeNull();
  });

  it("フォーカスがほかの会話の資料へ移っただけなら、見ている会話を替えない", () => {
    const places = placeAt(visit(`${A}?panel=approval&id=acme-app/1`, B), at(`${A}?panel=approval&id=acme-app/1`, BY_FOCUS));
    expect([places.talk, places.url]).toEqual([B, "waiting:approval:acme-app/1"]);
    // 「戻る」で同じ所へ戻ったときは、その会話を開き直す
    expect(placeAt(places, at(`${A}?panel=approval&id=acme-app/1`, BY_FOCUS), true).talk).toBe(A);
  });

  it("「戻る」「進む」でフォーカスの移動だった所へ戻ったら、その会話を見る", () => {
    const back = at(`${A}?panel=approval&id=acme-app/1`, BY_FOCUS);
    const before = visit(`${A}?panel=approval&id=acme-app/1`, `${B}?panel=queue`);
    expect(placeAt(before, back, true)).toMatchObject({ talk: A, url: "waiting:approval:acme-app/1" });
    expect(placeAt(before, back)).toMatchObject({ talk: B, url: "waiting:approval:acme-app/1" });
    expect(shown(placeAt(before, back, true), "progress")).toBe(`${A}?panel=queue`);
  });

  it("固定を外した直後に、前の進捗へのフォーカスの移動が届いても、今の会話の進捗のまま", () => {
    const places = placeAt(visit(`${B}?panel=queue`), at(`${A}?panel=queue`, BY_FOCUS));
    expect([places.talk, shown(places, "progress")]).toEqual([B, `${B}?panel=queue`]);
  });
});

describe("承認待ちの一覧の URL", () => {
  it("行の指定が無ければ詳細を開かず、行を指すと開く。開いている詳細と会話はそのまま残す", () => {
    expect(visit("/approvals")).toMatchObject({ url: null, details: {} });
    expect(visit("/approvals?connection=pending")).toMatchObject({ url: null, details: {} });
    const places = visit(A, "/approvals?item=approval%3Aa1", "/approvals");
    expect([places.talk, places.url, shown(places, "waiting:approval:a1")]).toEqual([A, null, "/approvals?item=approval%3Aa1"]);
  });
});

describe("承認待ちの詳細の場所", () => {
  it("行ごとに 1 つ開き、同じ依頼は、どの URL から開いても同じ 1 つの詳細に出す", () => {
    const places = visit("/approvals?item=approval%3Aa1", "/approvals?item=approval%3Aa2", `${A}?panel=approval&id=a1&tab=diff`, "/p/prj_1/approvals/a1?tab=evidence&ev=0");
    expect(openDetails(places).map(({ id, place }) => [id, place.search])).toEqual([
      ["waiting:approval:a1", "?item=approval%3Aa1&tab=evidence&ev=0"],
      ["waiting:approval:a2", "?item=approval%3Aa2"],
    ]);
  });

  it("最後に見た詳細は、覚えていなければ後から開いたもの", () => {
    const places = visit("/approvals?item=approval%3Aa1", "/approvals?item=approval%3Aa2", "/approvals?item=approval%3Aa1");
    expect(lastDetail(places)?.id).toBe("waiting:approval:a1");
    expect(lastDetail({ ...places, detail: null })?.id).toBe("waiting:approval:a2");
    expect(lastDetail(NO_PLACES)).toBeNull();
  });
});

describe("実行の詳細の場所", () => {
  it("進捗と別に開き、進捗は一覧のまま残る。その実行の会話も、同じ詳細の中で開く", () => {
    const places = visit(`${A}?panel=queue`, `${A}${RUN}`, `${A}?panel=talk&talk=t1&repo=acme-app&issue=5`);
    expect(openDocks(places).map(({ id }) => id)).toEqual(["progress", RUN_ID]);
    expect(shown(places, "progress")).toBe(`${A}?panel=queue`);
    expect(shown(places, RUN_ID)).toBe(`${A}?panel=talk&talk=t1&repo=acme-app&issue=5`);
  });

  it("ほかの会話か承認待ちの詳細へ移っても、会話を閉じても、開いた実行のまま残る", () => {
    const places = withoutSession(visit(`${A}${RUN}`, B, "/approvals?item=approval%3Aa1"), A, B);
    expect(shown(places, RUN_ID)).toBe(`${A}${RUN}`);
    expect(lastDetailTab(places)?.id).toBe("waiting:approval:a1");
  });

  it("開いている詳細を選び直しても、見ている会話を替えず、会話を閉じた後なら会話を開き直さない", () => {
    expect(placeAt(visit(`${A}${RUN}`, B), at(`${A}${RUN}`)).talk).toBe(B);
    const left = withoutSession(visit(`${A}${RUN}`), A, null);
    expect(placeAt(left, at(`${A}${RUN}`, BY_FOCUS)).talk).toBeNull();
    // 初めて開いた実行は、そのセッションの会話も開く
    expect(visit(B, `${A}${RUN}`).talk).toBe(A);
  });

  it("進捗の一覧で印を付ける行は、最後に見た実行。ほかのセッションの進捗では付けず、実行の会話を読んでいる間も実行の行に付ける", () => {
    const places = visit(`${A}${RUN}`, `${A}?panel=talk&talk=t1&repo=acme-app&issue=5`, B);
    expect(shownRun(places, "dev-0")).toBe(RUN);
    expect(shownRun(places, "dev-1")).toBe("");
    expect(shownRun({ ...places, run: null }, "dev-0")).toBe("");
    expect(shownRun(visit(`${A}?panel=talk&talk=t2`), "dev-0")).toBe("");
  });

  it("覚えた配置で開いていた実行を、覚えた URL で開き直す。フォーカスは移さない", () => {
    const kept = { progress: true, scenarios: false, pin: null, talk: B, details: [], runs: [{ id: RUN_ID, to: `${A}${RUN}` }] };
    const places = restored(NO_PLACES, kept);
    expect([places.talk, shown(places, "progress"), shown(places, RUN_ID)]).toEqual([B, `${B}?panel=queue`, `${A}${RUN}`]);
    expect(places.runs[RUN_ID]!.state).toEqual(BY_FOCUS);
  });
});

describe("エディターの URL", () => {
  it("そのセッションのファイルを指し、開いたファイルは開いているファイルの置き場が持つので、横のパネルの場所には残さない", () => {
    const places = visit(`${A}?panel=queue`, `${A}?panel=editor`);
    expect([places.url, places.talk, openDocks(places).map(({ id }) => id)]).toEqual(["files:dev-0", A, ["progress"]]);
  });

  it("別のセッションのファイルのタブへ移っただけなら、見ている会話を変えない", () => {
    const C = "/m/mch_1/c/dev-1/sessions/organizer-3";
    const places = placeAt(visit(A), at(`${C}?panel=editor`, BY_FOCUS));
    expect([places.url, places.talk]).toEqual(["files:dev-1", A]);
  });
});

describe("会話を閉じた後の場所", () => {
  it("閉じた会話に固定した進捗は、固定を外して残った会話に合わせる", () => {
    const places = withoutSession({ ...visit(`${A}?panel=queue`), pinned: true }, A, B);
    expect([places.talk, places.pinned, shown(places, "progress")]).toEqual([B, false, `${B}?panel=queue`]);
  });

  it("URL を承認待ちの詳細にそろえても、行の指し方のほかの後ろの値を落とさない", () => {
    expect(shown(visit("/p/prj_1/approvals/a1?connection=offline"), "waiting:approval:a1")).toBe("/approvals?item=approval%3Aa1&connection=offline");
    expect(shown(visit(`${A}?panel=approval&id=a1&connection=offline&tab=diff`), "waiting:approval:a1")).toBe("/approvals?item=approval%3Aa1&connection=offline&tab=diff");
  });

  it("会話の資料の URL で開いた詳細は、その会話を閉じても、資料のタブと根拠と通知のまま残る", () => {
    const opened = visit(`${A}?panel=question&id=acme-app%2F1&tab=evidence&ev=0&notice=ntc_1`);
    expect(shown(opened, "waiting:approval:acme-app/1")).toBe("/approvals?item=approval%3Aacme-app%2F1&tab=evidence&ev=0&notice=ntc_1");
    const left = withoutSession(opened, A, null);
    expect([left.talk, left.details]).toEqual([null, opened.details]);
  });
});

describe("覚えた配置を開き直す", () => {
  it("固定したセッションの進捗を開き直し、URL が指すものを先にする", () => {
    const kept = { progress: true, scenarios: false, pin: A, talk: B, details: [], runs: [] };
    const places = restored(NO_PLACES, kept);
    expect([places.talk, places.pinned, shown(places, "progress")]).toEqual([B, true, `${A}?panel=queue`]);
    const opened = restored(visit(`${B}?panel=queue`), kept);
    expect([opened.pinned, shown(opened, "progress")]).toEqual([false, `${B}?panel=queue`]);
  });

  it("開いていた承認待ちの詳細を、id が指す行で開き直す。利用者が開いたのではないので、フォーカスの移動と同じ印を付ける。URL が指す詳細は URL のまま", () => {
    const kept = { progress: false, scenarios: false, pin: null, talk: null, details: ["waiting:approval:acme-app/1", "waiting:approval:a2"] as const, runs: [] };
    const places = restored(visit("/approvals?item=approval%3Aa2&tab=diff"), kept);
    expect(shown(places, "waiting:approval:acme-app/1")).toBe("/approvals?item=approval%3Aacme-app%2F1");
    expect(places.details["waiting:approval:acme-app/1"]!.state).toEqual(BY_FOCUS);
    expect(shown(places, "waiting:approval:a2")).toBe("/approvals?item=approval%3Aa2&tab=diff");
  });

  it("前の形から引き継いだ進捗は、覚えた配置に依らず、固定しているかを前の形のままにする", () => {
    const now = visit(`${A}?panel=queue`);
    const kept = { progress: true, scenarios: false, talk: A, details: [], runs: [] };
    expect(restored({ ...now, pinned: true }, { ...kept, pin: null }, { focus: null }).pinned).toBe(true);
    expect(restored(now, { ...kept, pin: A }, { focus: null }).pinned).toBe(false);
  });

  it("前の形から引き継いだパネルは、フォーカスのあったものだけがフォーカスを受ける", () => {
    const now = visit(`${A}?panel=queue`, `${A}?panel=approval&id=acme-app/1`);
    const kept = { progress: true, scenarios: false, pin: null, talk: A, details: [], runs: [] };
    const detail = "waiting:approval:acme-app/1";
    const stays = (focus: DockPanelId | null) => {
      const { progress, details } = restored(now, kept, { focus });
      return [progress, details[detail]].map((place) => (place?.state as { stay?: boolean }).stay);
    };
    expect(stays(detail)).toEqual([true, false]);
    expect(stays(null)).toEqual([true, true]);
  });
});

describe("サイドバーの承認待ちの一覧で選んだ行", () => {
  it("最後に見た詳細の行を選び、ほかのパネルへ移っても残す。その詳細を閉じるか、詳細を開いていなければ、どの行も選ばない", () => {
    const opened = visit(A, "/approvals?item=approval%3Aa2", "/p/prj_1/approvals/a1");
    expect(sideListPlace(opened).search).toBe("?item=approval%3Aa1");
    expect(sideListPlace(placeAt(opened, at(`${A}?panel=queue`))).search).toBe("?item=approval%3Aa1");
    expect(sideListPlace({ ...opened, details: {} })).toMatchObject({ pathname: "/approvals", search: "" });
    expect(sideListPlace(visit(`${A}?panel=queue&id=a1`))).toMatchObject({ pathname: "/approvals", search: "" });
  });
});
