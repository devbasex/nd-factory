import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineNdfChange } from "@nd-factory/contracts/machine-endpoint";
import type { CommandResult } from "../src/command.ts";
import { createNdfSettingsDelivery, createNdfSettingsWriter } from "../src/ndf-setting-changes.ts";
import { type ContainerSettings, devOwnSettings, type PcSettings, pcSettingsPath, sessionOwnSettings } from "../src/ndf-settings.ts";

// 画面で変えた ndf設定を PC のファイルへ書き、コンテナへ渡す（docs/nd-factory/detail/ndf-settings.md）。キーと値は作り物

const metrics = { format: 1, ndf_version: "12.3.20" };
const ok = (items: object[] = []): CommandResult => ({ code: 0, stdout: JSON.stringify({ items, metrics }), stderr: "" });
const refused = (detail: string): CommandResult => ({ code: 2, stdout: JSON.stringify({ items: [], metrics: {}, cause: { kind: "invalid", detail } }), stderr: "" });
const DOWN: CommandResult = { code: 125, stdout: "", stderr: "docker が応えない" };
const define = (key: string, over: object = {}) => ({ kind: "setting-definition", key, type: "integer", description: key, scopes: ["user", "pc"], class: "normal", settable: true, pending: false, maximum: 9, ...over });
const SCHEMA = ok([define("sample.limit"), define("sample.mode", { class: "guard" }), define("sample.home", { scopes: ["user"] })]);
const change = (over: Partial<MachineNdfChange> = {}): MachineNdfChange => ({ change_id: "nsc_01890a5d-ac96-774b-bcce-0000000000a1", key: "sample.limit", value: "8", expected: null, ...over });

describe("createNdfSettingsWriter", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "nd-changes-"));
  });
  afterEach(() => rm(home, { recursive: true, force: true }));
  const path = (scope: "user" | "pc"): string => pcSettingsPath({}, home, scope);
  const put = async (scope: "user" | "pc", text: string): Promise<void> => {
    await mkdir(dirname(path(scope)), { recursive: true });
    await writeFile(path(scope), text);
  };
  const read = async (scope: "user" | "pc"): Promise<unknown> => JSON.parse(await readFile(path(scope), "utf8"));
  /** 一時のコンテナの NDF が `check` の答えを返す */
  const writer = (check: (files: PcSettings) => CommandResult | Promise<CommandResult> = () => ok()) =>
    createNdfSettingsWriter({ pathOf: path, runnerOf: async (files) => async (command) => (command === "schema" ? SCHEMA : Object.keys(files).length === 0 ? ok() : await check(files)), containerOf: async () => null, onResult: () => undefined, onProblem: () => undefined });

  it("所有PC の値を足し、変え、消す。ほかのキーと書き方は残す", async () => {
    await put("pc", '{"version":1,"sample":{"other":"x"},"queue":{"concurrency":2}}');
    const w = writer();
    await w.accept({ user: null, changes: [change()] });
    expect(await read("pc")).toEqual({ version: 1, sample: { other: "x", limit: 8 }, queue: { concurrency: 2 } });
    await w.accept({ user: null, changes: [change({ value: "9", expected: "8" })] });
    expect(await read("pc")).toMatchObject({ sample: { limit: 9 } });
    await w.accept({ user: null, changes: [change({ value: null, expected: "9" })] });
    expect(await read("pc")).toEqual({ version: 1, sample: { other: "x" }, queue: { concurrency: 2 } });
    const results = w.results();
    expect(results?.results).toEqual([{ change_id: change().change_id, state: "applied", current: null, text: "" }]);
    if (results === null) throw new Error("結果が無い");
    w.sent(results);
    expect(w.results()).toBeNull();
  });

  it("画面で見ていた値から変わっていれば、書かずに今の値を返す。もう望む値なら、済みにする", async () => {
    await put("pc", '{"version":1,"sample":{"limit":3}}');
    const w = writer();
    await w.accept({ user: null, changes: [change({ expected: "5" })] });
    expect(w.results()?.results).toMatchObject([{ state: "conflict", current: "3" }]);
    expect(await read("pc")).toMatchObject({ sample: { limit: 3 } });
    await w.accept({ user: null, changes: [change({ value: "3", expected: "5" })] });
    expect(w.results()?.results).toMatchObject([{ state: "applied" }]);
  });

  it.each([
    ["変えられない区分", change({ key: "sample.mode", value: '"ask"' })],
    ["知らないキー", change({ key: "future.key" })],
    ["所有PC に置けないキー", change({ key: "sample.home" })],
    ["範囲の外の値", change({ value: "10" })],
    ["形の違う値", change({ value: '"8"' })],
  ])("サーバーから届いても、%sは書かない", async (_name, given) => {
    const w = writer();
    await w.accept({ user: null, changes: [given] });
    expect(w.results()?.results).toMatchObject([{ state: "failed" }]);
    await expect(read("pc")).rejects.toThrow();
  });

  it("NDF が断った全体は書かず、理由を返す。今だけ確かめられなければ結果を出さず、渡し直しを待つ", async () => {
    const w = writer(() => refused("/home/ops/.config/ndf/settings/pc.json の sample.limit が範囲の外"));
    await w.accept({ user: { version: 3, values: [{ key: "sample.limit", value: "4" }] }, changes: [change()] });
    expect(w.results()).toEqual({ user: { version: 3, problem: expect.stringContaining("sample.limit が範囲の外") }, results: [expect.objectContaining({ state: "failed", text: "~/.config/ndf/settings/pc.json の sample.limit が範囲の外" })] });
    const down = writer(() => DOWN);
    await down.accept({ user: { version: 3, values: [] }, changes: [change()] });
    expect(down.results()).toBeNull();
    await expect(read("pc")).rejects.toThrow();
    await expect(read("user")).rejects.toThrow();
  });

  it("確かめている間に PC で書き換わったら、読み直して判定し直す", async () => {
    await put("pc", '{"version":1}');
    let first = true;
    const w = writer(async () => {
      if (first) await put("pc", '{"version":1,"sample":{"other":"y"}}');
      first = false;
      return ok();
    });
    await w.accept({ user: null, changes: [change()] });
    expect(await read("pc")).toEqual({ version: 1, sample: { other: "y", limit: 8 } });
  });

  it("ユーザーの設定は、届いた全体で置き換え、受け取った版を返す。形の違う値があれば置き換えない", async () => {
    await put("user", '{"version":1,"sample":{"limit":1,"old":true}}');
    const w = writer();
    await w.accept({ user: { version: 2, values: [{ key: "sample.limit", value: "6" }, { key: "future.key", value: "true" }] }, changes: [] });
    expect(await read("user")).toEqual({ version: 1, sample: { limit: 6 }, future: { key: true } });
    expect(w.results()).toEqual({ user: { version: 2, problem: null }, results: [] });
    await w.accept({ user: { version: 3, values: [{ key: "sample.mode", value: '"ask"' }] }, changes: [] });
    expect(w.results()?.user).toEqual({ version: 3, problem: "sample.mode" });
    expect(await read("user")).toMatchObject({ sample: { limit: 6 } });
  });
});

describe("コンテナの変更", () => {
  const PATH = "/home/ops/.config/ndf/settings/container.json";
  const schema = ok([define("sample.limit", { scopes: ["container"] }), define("sample.name", { type: "string", maximum: undefined, scopes: ["container"] }), define("sample.mode", { class: "guard", scopes: ["container"] })]);
  /** コンテナ 1 つの NDF。`beforeWrite` は、読んでから書くまでの間に起きること */
  const container = (values: Record<string, unknown> = {}, beforeWrite: () => void = () => undefined) => {
    let revision = 1;
    const state = { values, down: false, put: (key: string, value: unknown) => ((state.values = { ...state.values, [key]: value }), (revision += 1)) };
    const own: ContainerSettings = {
      list: async () => (state.down ? DOWN : { code: 0, stdout: JSON.stringify({ items: Object.entries(state.values).map(([key, value]) => ({ kind: "setting", key, value, scope: "container" })), metrics: { ...metrics, revisions: { container: { [PATH]: String(revision) } } } }), stderr: "" }),
      schema: async () => schema,
      write: async (key, value, seen) => {
        beforeWrite();
        if (seen !== String(revision)) return { code: 1, stdout: JSON.stringify({ items: [], metrics: { ...metrics, revision: String(revision) }, cause: { kind: "refused", detail: "読んだ後に変わった" } }), stderr: "" };
        if (value === "7") return refused(`${PATH} の sample.limit が範囲の外`);
        const { [key]: _old, ...others } = state.values;
        state.values = value === null ? others : { ...others, [key]: key === "sample.name" ? value : JSON.parse(value) };
        revision += 1;
        return ok();
      },
    };
    return { state, own };
  };
  const writerOf = (containers: Record<string, ContainerSettings>) =>
    createNdfSettingsWriter({ pathOf: () => "/dev/null/none", runnerOf: async () => null, containerOf: async (place) => containers[place] ?? null, onResult: () => undefined, onProblem: () => undefined });
  const resultOf = async (w: ReturnType<typeof writerOf>, over: Partial<MachineNdfChange>) => {
    await w.accept({ user: null, changes: [change({ place: "a", ...over })] });
    return w.results()?.results[0];
  };

  it("2 つのコンテナの片方だけを、追加・編集・削除する。イメージがまだ無くても書ける", async () => {
    const [a, b] = [container(), container({ "sample.limit": 2 })];
    const w = writerOf({ a: a.own, b: b.own });
    expect(await resultOf(w, {})).toMatchObject({ state: "applied" });
    expect(a.state.values).toEqual({ "sample.limit": 8 });
    await resultOf(w, { value: "9", expected: "8" });
    expect(a.state.values).toEqual({ "sample.limit": 9 });
    await resultOf(w, { value: null, expected: "9" });
    await resultOf(w, { key: "sample.name", value: '"-x y"' });
    expect(a.state.values).toEqual({ "sample.name": "-x y" });
    expect(b.state.values).toEqual({ "sample.limit": 2 });
    expect([w.writesOf("a"), w.writesOf("b")]).toEqual([4, 0]);
  });

  it("画面で見ていた値から変わっていれば、書かずに今の値を返す", async () => {
    const a = container({ "sample.limit": 3 });
    expect(await resultOf(writerOf({ a: a.own }), { expected: "5" })).toMatchObject({ state: "conflict", current: "3" });
    expect(a.state.values).toEqual({ "sample.limit": 3 });
  });

  it("書く瞬間にファイルが変わったら、読み直して判定し直す。違うキーなら書き、同じキーなら書かない", async () => {
    for (const [key, expected] of [["sample.name", { state: "applied" }], ["sample.limit", { state: "conflict", current: "4" }]] as const) {
      let once = true;
      const a = container({}, () => {
        if (once) a.state.put(key, key === "sample.name" ? "x" : 4);
        once = false;
      });
      expect(await resultOf(writerOf({ a: a.own }), {})).toMatchObject(expected);
    }
  });

  it.each([
    ["変えられない区分", { key: "sample.mode", value: '"ask"' }],
    ["知らないキー", { key: "future.key" }],
    ["範囲の外の値", { value: "10" }],
  ])("サーバーから届いても、%sは書かない", async (_name, given) => {
    const a = container();
    expect(await resultOf(writerOf({ a: a.own }), given)).toMatchObject({ state: "failed" });
    expect(a.state.values).toEqual({});
  });

  it("NDF が断った理由を返す。コンテナが止まっているか今だけ読めなければ、結果を出さずに渡し直しを待つ", async () => {
    const a = container();
    expect(await resultOf(writerOf({ a: a.own }), { value: "7" })).toMatchObject({ state: "failed", text: "~/.config/ndf/settings/container.json の sample.limit が範囲の外" });
    a.state.down = true;
    expect(await resultOf(writerOf({ a: a.own }), {})).toBeUndefined();
    expect(await resultOf(writerOf({}), {})).toBeUndefined();
  });

  it("コンテナの中で `ndf settings` を、読んだ中身のハッシュと書いた人を付けて打つ", async () => {
    const calls: (readonly string[])[] = [];
    const docker = async (args: readonly string[]) => (calls.push(args), ok());
    await sessionOwnSettings(docker, "nd-a").write("sample.limit", "8", "abc");
    await devOwnSettings(docker, "d1").write("sample.limit", null, null);
    expect(calls.map((args) => [args[1], args.slice(args.indexOf("settings")).join(" ")])).toEqual([
      ["nd-a", "settings set --scope container --by nd-factory --if-revision abc -- sample.limit 8"],
      ["d1", "settings unset --scope container --by nd-factory -- sample.limit"],
    ]);
  });
});

describe("createNdfSettingsDelivery", () => {
  const setup = (answer: () => CommandResult = () => ok()) => {
    const given: [string, string][] = [];
    const delivery = createNdfSettingsDelivery();
    const sync = (files: PcSettings): Promise<void> => delivery.sync("a", async (scope, text) => (given.push([scope, text]), answer()), files);
    return { given, delivery, sync };
  };

  it("変わったものだけを渡す。渡した後に PC から消えたら空にし、1 度も無いものには触れない", async () => {
    const { given, sync, delivery } = setup();
    await sync({ pc: "1" });
    await sync({ pc: "1" });
    const stamp = delivery.stampOf("a");
    await sync({});
    await sync({});
    expect(given).toEqual([["pc", "1"], ["pc", '{"version":1}\n']]);
    expect(delivery.stampOf("a")).not.toBe(stamp);
  });

  it("NDF が断った理由を場所ごとに返し、同じ中身は渡し直さない。今だけ渡せなければ、次に渡し直す", async () => {
    let answer = DOWN;
    const { given, sync, delivery } = setup(() => answer);
    await sync({ user: "1" });
    expect(delivery.undeliveredOf("a")).toEqual([]);
    answer = refused("sample.limit の形が違う");
    await sync({ user: "1" });
    await sync({ user: "1" });
    expect(given).toHaveLength(2);
    expect(delivery.undeliveredOf("a")).toEqual([{ scope: "user", text: "sample.limit の形が違う" }]);
    // 止めた後に動かしたコンテナへは、もう 1 度渡す
    delivery.retain([]);
    expect(delivery.undeliveredOf("a")).toEqual([]);
    await sync({ user: "1" });
    expect(given).toHaveLength(3);
  });
});
