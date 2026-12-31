import type { Capacity } from "@nd-factory/contracts/capacity";
import { act, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type Change, type InstantSave, SaveField, SaveResult, useInstantSave } from "../src/screens/shared/instant-save.tsx";
import { createI18n } from "../src/i18n/context.ts";
import { reasonKey } from "../src/i18n/translate.ts";
import { useScreenRead } from "../src/screens/shared/read.ts";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// すぐ保存と「元に戻す」の共通の部品。secrets-page.md の「すぐ保存するときの決まり」「元に戻す」と、project-settings.md の「保存と元に戻す」の
// 決まりの行ごとに確かめる。シークレットの行（版を持つ）と、リポジトリの文書の場所（版を持たない）を変える小さなページで動かす

const { t } = createI18n("ja", "UTC", () => NOW);

type Row = { id: string; always: boolean; text: string; version: number | null };
type Item = Record<string, unknown>;
type Answer = "network" | { status: number; reason: string; capacity?: Capacity } | "ok";

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const SECRET = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const REPO = "repo_01935b4e-7c2a-7d10-8f3e-00000000a201";

/** 送った変更が効く作り物のサーバー。answers は、書く操作の応答を順に決める（尽きたら成功）。gate は、書く操作の応答を待たせる */
function server(versioned = true) {
  const state = { row: { id: SECRET, always: true, text: "前の用途", version: versioned ? 3 : null } as Row, readable: true, online: true };
  const sent: Item[] = [];
  const answers: Answer[] = [];
  // 応答は届かないが、サーバーでは済んだか
  let lands = false;
  let gate: Promise<void> | null = null;
  const reply = (result: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION });
  const apply = (item: Item) => {
    const { row } = state;
    state.row = { ...row, ...("delivery" in item ? { always: item["delivery"] === "always" } : {}), ...("description" in item ? { text: String(item["description"]) } : {}), ...("doc_branch" in item ? { text: String(item["doc_branch"]) } : {}), version: row.version === null ? null : row.version + 1 };
  };
  const client = {
    call: async (name: string, items: readonly Item[]): Promise<ApiReply> => {
      if (name === "secrets.list") return state.readable ? reply({ ok: true, items: [state.row], next_cursor: null }) : ({ kind: "network", owner: SESSION } as ApiReply);
      const item = items[0]!;
      sent.push(item);
      if (gate !== null) await gate;
      const answer = answers.shift() ?? "ok";
      if (answer === "network") {
        if (lands) apply(item);
        return { kind: "network", owner: SESSION } as ApiReply;
      }
      if (answer !== "ok") return reply({ ok: false, ...answer });
      if (state.row.version !== null && item["version"] !== state.row.version) return reply({ ok: false, status: 409, reason: "version_mismatch" });
      apply(item);
      return reply({ ok: true, item: state.row });
    },
  } as unknown as RouteClient<"R28">;
  const io: ScreenIo = {
    online: () => state.online,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW } as ScreenIo["clock"],
  };
  const hold = () => {
    let free = () => {};
    gate = new Promise((resolve) => (free = resolve));
    return () => {
      gate = null;
      free();
    };
  };
  return { state, sent, answers, client, io, hold, other: (change: Partial<Row>) => (state.row = { ...state.row, ...change, version: state.row.version === null ? null : state.row.version + 1 }), landing: () => (lands = true) };
}

function Page({ world: { client, io }, expose }: { world: ReturnType<typeof server>; expose: (save: InstantSave<Row>) => void }) {
  const read = useScreenRead({ reads: [{ op: "secrets.list", item: { holder: "user" } }], returnTo: "/", offline: "unreadable", select: (parts) => (parts["secrets.list"] ?? []) as Row[] }, client, io);
  const rows = "value" in read ? read.value : null;
  const save = useInstantSave<Row, "R28">(client, io, {
    returnTo: "/",
    read,
    stateOf: () => rows?.[0],
    versionOf: (row) => row.version,
    confirmed: (item, after) => (after.version === null ? after : (item as Row)),
  });
  useEffect(() => {
    expose(save);
  });
  const [field, setField] = useState<string | null>(null);
  const row = save.shown(SECRET);
  if (row === undefined) return null;
  const versioned = row.version !== null;
  const call = (values: Item, base: Row): ReturnType<Change<Row>["call"]> =>
    versioned ? { op: "secrets.update", values, ids: { holder: "user", secret_id: SECRET }, check: { version: base.version } } : { op: "repositories.update", values, ids: { project_id: PROJECT, repo_id: REPO } };
  const saveText = (text: string) =>
    save.press({
      target: SECRET,
      part: "text",
      next: (now) => ({ ...now, text }),
      call: (after, base) => call(versioned ? { description: after.text } : { doc_branch: after.text, doc_paths: ["docs"] }, base),
      landed: (now, after) => now.text === after.text,
      done: "screens.secrets.detail.useSaved",
      undo: { done: "screens.secrets.detail.undone" },
      field: true,
      onSaved: () => setField(null),
    });
  const toggle = (always: boolean, origin: HTMLElement) =>
    save.press({
      target: SECRET,
      part: "always",
      next: (now) => ({ ...now, always }),
      call: (after, base) => call({ delivery: after.always ? "always" : "ask" }, base),
      landed: (now, after) => now.always === after.always,
      done: "screens.secrets.detail.offAlways",
      undo: { done: "screens.secrets.detail.undoneWide" },
      origin,
    });
  return (
    <>
      <section data-save-part="always">
        <input type="checkbox" checked={row.always} disabled={!io.online()} onChange={(event) => toggle(event.target.checked, event.target)} />
        <SaveResult save={save} target={SECRET} part="always" online={io.online()} />
      </section>
      <section data-save-part="text">
        {field === null ? (
          <button type="button" onClick={() => setField(row.text)}>
            編集
          </button>
        ) : (
          <SaveField label="screens.secrets.save" ready={field !== row.text} busy={save.saving(SECRET, "text")} online={io.online()} onSave={() => saveText(field)} onCancel={() => setField(null)}>
            <textarea value={field} onChange={(event) => setField(event.target.value)} />
          </SaveField>
        )}
        <p data-text="">{row.text}</p>
        <SaveResult save={save} target={SECRET} part="text" online={io.online()} />
      </section>
    </>
  );
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      return check();
    } catch {
      // まだ終わっていない
    }
  }
  check();
}

async function open(world: ReturnType<typeof server>, guideMode: "standard" | "beginner" = "standard") {
  let save!: InstantSave<Row>;
  const { host, rerender } = render(<Page world={world} expose={(now) => (save = now)} />, { guideMode } as Parameters<typeof render>[1]);
  const box = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await until(() => expect(box()).not.toBeNull());
  const button = (name: string) => [...host.querySelectorAll("button")].find((one) => one.textContent === name);
  return {
    host,
    box,
    button,
    result: (part: string) => host.querySelector(`[data-save-part="${part}"] [data-save-result]`),
    status: () => host.querySelector('[role="status"]')?.textContent,
    alert: () => host.querySelector('[role="alert"]')?.textContent,
    text: () => host.querySelector("[data-text]")!.textContent,
    area: () => host.querySelector("textarea"),
    save: () => save,
    redraw: () => rerender(<Page world={world} expose={(now) => (save = now)} />),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

describe("すぐ保存", () => {
  it("選ぶ・外す: 押すとすぐ送り、保存している間もその変更を見せ、結果をそのまとまりの下に role=status で出す", async () => {
    const world = server();
    const page = await open(world);
    const free = world.hold();
    click(page.box());
    expect(page.box().checked).toBe(false);
    expect(page.status()).toBe("保存しています");
    free();
    await until(() => expect(page.status()).toBe("開始時に選んだ回だけ渡すようにしました"));
    expect(world.sent).toEqual([{ holder: "user", secret_id: SECRET, version: 3, delivery: "ask" }]);
    expect(page.result("always")).not.toBeNull();
    expect(page.result("text")).toBeNull();
  });

  it("続けて押した: 押した順に 1 件ずつ送り、前の結果の版を使う", async () => {
    const world = server();
    const page = await open(world);
    const free = world.hold();
    click(page.box());
    click(page.box());
    await until(() => expect(world.sent).toHaveLength(1));
    free();
    await until(() => expect(world.sent).toHaveLength(2));
    await until(() => expect(page.status()).not.toBe("保存しています"));
    expect(world.sent.map((item) => [item["version"], item["delivery"]])).toEqual([[3, "ask"], [4, "always"]]);
    expect(page.alert()).toBeUndefined();
  });

  it("続けて押した: 1 つが失敗したら、残りは送らずに捨てる", async () => {
    const world = server();
    const page = await open(world);
    world.answers.push({ status: 403, reason: "forbidden" });
    const free = world.hold();
    click(page.box());
    click(page.box());
    click(page.box());
    free();
    await until(() => expect(page.alert()).toContain("保存できませんでした"));
    expect(world.sent).toHaveLength(1);
    expect(page.box().checked).toBe(true);
  });

  it.each(["standard", "beginner"] as const)("待っても通らない上限で断られ、API が値を返したら、理由の文と一緒に今の値・上限・減らし方を出す（%s）", async (guideMode) => {
    const world = server();
    const page = await open(world, guideMode);
    const reply = refusedAtLimit("too_many_projects", 21, 20);
    world.answers.push(reply);
    click(page.box());
    await until(() => expect(page.alert()).toContain(t(reasonKey("too_many_projects"))));
    expect(capacityTextOf(page.host)).toBe(capacityWords(reply.capacity));
  });

  it("待っても通らない上限で断られても、API が値を返さなければ、理由の文だけを出す", async () => {
    const world = server();
    const page = await open(world);
    world.answers.push({ status: 409, reason: "too_many_projects" });
    click(page.box());
    await until(() => expect(page.alert()).toContain(t(reasonKey("too_many_projects"))));
    expect(capacityTextOf(page.host)).toBeUndefined();
  });

  it("失敗: 前の状態へ戻し、理由と「もう一度」を role=alert で出す。押すともう一度送り、フォーカスは押した所へ戻る", async () => {
    const world = server();
    const page = await open(world);
    world.answers.push({ status: 403, reason: "forbidden" });
    click(page.box());
    await until(() => expect(page.alert()).toMatch(/^保存できませんでした。前のままです。 .+/));
    expect(page.box().checked).toBe(true);
    click(page.button("もう一度"));
    expect(document.activeElement).toBe(page.box());
    await until(() => expect(page.status()).toBe("開始時に選んだ回だけ渡すようにしました"));
    expect(page.box().checked).toBe(false);
  });

  it("ほかで先に変わった: 読み直して今の状態を出し、自動では送り直さず、「もう一度」も出さない", async () => {
    const world = server();
    const page = await open(world);
    world.other({ text: "ほかの人の用途" });
    click(page.box());
    await until(() => expect(page.alert()).toContain("ほかの端末か人が先に変更しました"));
    expect(page.text()).toBe("ほかの人の用途");
    expect(page.box().checked).toBe(true);
    expect(page.button("もう一度")).toBeUndefined();
    expect(world.sent).toHaveLength(1);
    // もう一度変えれば、今の版で送る
    click(page.box());
    await until(() => expect(page.status()).toBe("開始時に選んだ回だけ渡すようにしました"));
    expect(world.sent[1]).toMatchObject({ version: 4 });
  });

  it.each([
    ["変わっていれば成功", true, false],
    ["変わっていなければ前の状態", false, true],
  ])("結果が分からない: 読み直して確かめ、%sを出す", async (_label, landed, checked) => {
    const world = server();
    if (landed) world.landing();
    const page = await open(world);
    world.answers.push("network");
    click(page.box());
    await until(() => expect(page.status() === "保存しています" ? null : (page.status() ?? page.alert())).toContain(landed ? "開始時に選んだ回だけ" : "前のままです"));
    expect(page.box().checked).toBe(checked);
    expect(world.sent).toHaveLength(1);
    expect(page.button("元に戻す") !== undefined).toBe(landed);
  });

  it("結果が分からない: 読み直せなければそう書き、「もう一度」は送り直さずに今の状態を確かめる", async () => {
    const world = server();
    world.landing();
    const page = await open(world);
    world.answers.push("network");
    world.state.readable = false;
    click(page.box());
    await until(() => expect(page.alert()).toContain("確認できませんでした"));
    world.state.readable = true;
    click(page.button("もう一度"));
    await until(() => expect(page.status()).toBe("開始時に選んだ回だけ渡すようにしました"));
    expect(world.sent).toHaveLength(1);
  });

  it("つながらない: 変える操作と「元に戻す」を押せず、後で送ることもしない", async () => {
    const world = server();
    const page = await open(world);
    click(page.box());
    await until(() => expect(page.button("元に戻す")).toBeDefined());
    world.state.online = false;
    page.redraw();
    expect([page.box().disabled, page.button("元に戻す")!.disabled]).toEqual([true, true]);
    world.state.online = true;
    page.redraw();
    await until(() => expect(page.button("元に戻す")!.disabled).toBe(false));
    expect(world.sent).toHaveLength(1);
  });
});

describe("元に戻す", () => {
  it("戻し方: 前の内容を、保存した後の版で送るふつうの変更を 1 回呼び、フォーカスを押した所へ返す。戻した結果には「元に戻す」を出さない", async () => {
    const world = server();
    const page = await open(world);
    click(page.box());
    await until(() => expect(page.button("元に戻す")).toBeDefined());
    click(page.button("元に戻す"));
    expect(document.activeElement).toBe(page.box());
    await until(() => expect(page.status()).toContain("この間に開始したセッションがあれば"));
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1]).toEqual({ holder: "user", secret_id: SECRET, version: 4, delivery: "always" });
    expect(page.box().checked).toBe(true);
    expect(page.button("元に戻す")).toBeUndefined();
  });

  it("残す長さ: 秒では消えず、次の変更をすると最後の 1 つだけになり、項目を閉じると消える", async () => {
    const world = server();
    const page = await open(world);
    click(page.box());
    await until(() => expect(page.result("always")).not.toBeNull());
    click(page.button("編集"));
    typeInto(page.area(), "新しい用途");
    click(page.button("保存"));
    await until(() => expect(page.result("text")).not.toBeNull());
    expect(page.result("always")).toBeNull();
    act(() => page.save().clear());
    expect(page.button("元に戻す")).toBeUndefined();
  });

  it("ほかの人が変えていたら戻さず、重なりと同じに扱う", async () => {
    const world = server();
    const page = await open(world);
    click(page.box());
    await until(() => expect(page.button("元に戻す")).toBeDefined());
    world.other({ text: "ほかの人の用途" });
    click(page.button("元に戻す"));
    await until(() => expect(page.alert()).toContain("ほかの端末か人が先に変更しました"));
    expect(world.state.row).toMatchObject({ always: false, text: "ほかの人の用途" });
  });

  it.each([
    ["自分が保存したままなら戻す", false],
    ["ほかで変わっていれば送らない", true],
  ])("版を持たない操作は、戻す前に読み直し、%s", async (_label, changed) => {
    const world = server(false);
    const page = await open(world);
    click(page.button("編集"));
    typeInto(page.area(), "main");
    click(page.button("保存"));
    await until(() => expect(page.button("元に戻す")).toBeDefined());
    if (changed) world.other({ text: "ほかの人の場所" });
    click(page.button("元に戻す"));
    await until(() => expect(changed ? page.alert() : page.status()).toContain(changed ? "ほかの端末か人が先に変更しました" : "元に戻しました"));
    expect(world.sent).toHaveLength(changed ? 1 : 2);
    expect(page.text()).toBe(changed ? "ほかの人の場所" : "前の用途");
  });
});

describe("文字の欄", () => {
  it("読む形で出し、「編集」で開いたときだけ「保存」と「キャンセル」を出す。変えるまで保存できず、Esc でも終える", async () => {
    const page = await open(server());
    expect([page.button("保存"), page.button("キャンセル")]).toEqual([undefined, undefined]);
    click(page.button("編集"));
    expect(page.button("保存")!.disabled).toBe(true);
    typeInto(page.area(), "新しい用途");
    expect(page.button("保存")!.disabled).toBe(false);
    act(() => {
      page.area()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect([page.area(), page.text()]).toEqual([null, "前の用途"]);
  });

  it.each([
    ["失敗", (world: ReturnType<typeof server>) => void world.answers.push({ status: 400, reason: "description_looks_secret" })],
    ["ほかで先に変わった", (world: ReturnType<typeof server>) => void world.other({ always: false })],
  ])("%s: 欄の入力は残し、直して「保存」で送り直せる", async (_label, trouble) => {
    const world = server();
    const page = await open(world);
    click(page.button("編集"));
    typeInto(page.area(), "新しい用途");
    trouble(world);
    click(page.button("保存"));
    await until(() => expect(page.alert()).toBeDefined());
    expect(page.area()!.value).toBe("新しい用途");
    expect(page.button("もう一度")).toBeUndefined();
    typeInto(page.area(), "直した用途");
    click(page.button("保存"));
    await until(() => expect(page.status()).toBe("用途を保存しました"));
    expect(world.state.row.text).toBe("直した用途");
    expect(page.area()).toBeNull();
  });
});

// ページの部品を通さずに押す変更。call だけを差し替える
const changeOf = (over: Partial<Change<Row>> = {}): Change<Row> => ({
  target: SECRET,
  part: "always",
  next: (now) => ({ ...now, always: false }),
  call: (after, base) => ({ op: "secrets.update", values: { delivery: after.always ? "always" : "ask" }, ids: { holder: "user", secret_id: SECRET }, check: { version: base.version } }),
  landed: (now, after) => now.always === after.always,
  done: "screens.secrets.detail.offAlways",
  ...over,
});
const settledNote = async (page: Awaited<ReturnType<typeof open>>) => {
  await until(() => expect(page.save().saving(SECRET, "always")).toBe(false));
  return page.save().note;
};

describe("確定しない結果の出し分け", () => {
  it("つながらなければ、つながってからと出して前の状態に戻す", async () => {
    const world = server();
    const page = await open(world);
    world.state.online = false;
    act(() => page.save().press(changeOf()));
    expect(await settledNote(page)).toMatchObject({ alert: true, text: { key: "instantSave.failed" }, reason: "common.needsConnection", code: null });
    expect(page.box().checked).toBe(true);
    expect(world.sent).toEqual([]);
  });

  it("別のタブが確かめていれば、そう出す", async () => {
    const world = server();
    const locks = { request: async (_name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn(null) };
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
    const page = await open(world);
    act(() => page.save().press(changeOf()));
    expect(await settledNote(page)).toMatchObject({ text: { key: "instantSave.failed" }, reason: "write.busy" });
  });

  it.each([
    ["組めない操作", { call: () => ({ op: "nothing.update", values: {}, ids: {} }) }],
    ["途中で投げた変更", { call: () => { throw new Error("組めない"); } }],
  ])("%sは、理由を添えずに失敗を出す", async (_label, over) => {
    const world = server();
    const page = await open(world);
    act(() => page.save().press(changeOf(over)));
    expect(await settledNote(page)).toMatchObject({ text: { key: "instantSave.failed" }, reason: null, code: null, retry: expect.any(Function) });
    expect(world.sent).toEqual([]);
  });

  it("ページを離れて送るのをやめた変更は、結果を出さずに捨てる", async () => {
    const world = server();
    const { call } = world.client;
    world.client.call = (async (name: string, items: never) => (name === "secrets.list" ? call(name as never, items) : { kind: "aborted" })) as never;
    const page = await open(world);
    act(() => page.save().press(changeOf()));
    expect(await settledNote(page)).toBeNull();
    expect(page.box().checked).toBe(true);
  });
});

describe("読み直しと、結果に添えるもの", () => {
  it("版を持たないものは、戻す前に読み直せなければ、戻さずに失敗を出す", async () => {
    const world = server(false);
    const page = await open(world);
    const call = () => ({ op: "repositories.update", values: { doc_branch: "main", doc_paths: ["docs"] }, ids: { project_id: PROJECT, repo_id: REPO } });
    act(() => page.save().press(changeOf({ call, next: (now) => ({ ...now, text: "main" }), undo: { done: "screens.secrets.detail.undone" } })));
    await until(() => expect(page.button("元に戻す")).toBeDefined());
    world.state.readable = false;
    click(page.button("元に戻す"));
    await until(() => expect(page.alert()).toContain("保存できませんでした"));
    expect(world.sent).toHaveLength(1);
    expect(page.button("もう一度")).toBeDefined();
  });

  it("結果が分からず、読み直すとほかで変わっていれば、重なりと同じに扱う。文言は変更ごとに替えられる", async () => {
    const world = server();
    const page = await open(world);
    world.answers.push("network");
    world.other({ text: "ほかの人の用途" });
    act(() => page.save().press(changeOf({ conflict: "common.needsConnection" })));
    expect(await settledNote(page)).toMatchObject({ alert: true, text: { key: "common.needsConnection" }, retry: null, undo: null });
  });

  it("「元に戻す」を持たない変更は出さず、保存できたことを 1 回知らせる", async () => {
    const world = server();
    const page = await open(world);
    let saved = 0;
    act(() => page.save().press(changeOf({ onSaved: () => void (saved += 1), done: { key: "screens.secrets.detail.offAlways", params: { n: 1 } } })));
    expect(await settledNote(page)).toMatchObject({ alert: false, text: { params: { n: 1 } }, undo: null, retry: null });
    expect(saved).toBe(1);
  });

  it("結果の分からない件が残っていても、次に押した変更は続けて送る", async () => {
    const world = server();
    const page = await open(world);
    world.answers.push("network");
    act(() => page.save().press(changeOf()));
    expect(await settledNote(page)).toMatchObject({ text: { key: "instantSave.failed" }, reason: null });
    act(() => page.save().press(changeOf()));
    expect(await settledNote(page)).toMatchObject({ alert: false, text: { key: "screens.secrets.detail.offAlways" } });
    expect(world.sent).toHaveLength(2);
  });

  it("今の状態を読めていないものへの変更は、送らず結果も出さない", async () => {
    const world = server();
    world.state.readable = false;
    let save!: InstantSave<Row>;
    render(<Page world={world} expose={(now) => (save = now)} />);
    act(() => save.press(changeOf()));
    await until(() => expect(save.saving(SECRET, "always")).toBe(false));
    expect([save.note, save.shown(SECRET), world.sent]).toEqual([null, undefined, []]);
  });
});
