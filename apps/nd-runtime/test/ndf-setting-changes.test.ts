import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineNdfChange } from "@nd-factory/contracts/machine-endpoint";
import type { CommandResult } from "../src/command.ts";
import { createNdfSettingsDelivery, createNdfSettingsWriter } from "../src/ndf-setting-changes.ts";
import { type PcSettings, pcSettingsPath } from "../src/ndf-settings.ts";

// フロントで変えた ndf設定を PC のファイルへ書き、コンテナへ渡す（docs/nd-factory/detail/ndf-settings.md）。キーと値は作り物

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
    createNdfSettingsWriter({ flagNamesPath: join(home, "ndf-flag-names.json"), pathOf: path, runnerOf: async (files) => async (command) => (command === "schema" ? SCHEMA : Object.keys(files).length === 0 ? ok() : await check(files)), onResult: () => undefined, onProblem: () => undefined });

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

  it("フロントで見ていた値から変わっていれば、書かずに今の値を返す。もう望む値なら、済みにする", async () => {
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

  // NOTE: 現状固定（#3712 のリファクタリングの前）。根拠は仕様でなく今の出力
  it("PC のファイルが壊れていれば書かずに失敗を返し、送る間に替わった結果は残す（現状固定）", async () => {
    await put("pc", "壊れた JSON");
    const w = writer();
    await w.accept({ user: { version: 1, values: [] }, changes: [change()] });
    const first = w.results()!;
    expect(first.results).toMatchObject([{ state: "failed", text: "pc.json" }]);
    expect(await readFile(path("pc"), "utf8")).toBe("壊れた JSON");
    await put("pc", '{"version":1}');
    await w.accept({ user: { version: 2, values: [] }, changes: [change()] });
    w.sent(first);
    expect(w.results()).toMatchObject({ user: { version: 2, problem: null }, results: [{ state: "applied" }] });
  });

  describe("管理で決めた NDF のフラグ（#1701）", () => {
    const flag = (name: string, on: boolean) => ({ name: `features.${name}`, on });

    it("受けたフラグだけを書き、手で書いた値は残す。受けなくなったフラグは、起き直した後でも消す", async () => {
      await put("user", '{"version":1,"sample":{"limit":1},"features":{"mine":true}}');
      await writer().acceptFlags([flag("digest", false), flag("review", true)]);
      expect(await read("user")).toEqual({ version: 1, sample: { limit: 1 }, features: { mine: true, digest: false, review: true } });
      await writer().acceptFlags([flag("review", false)]);
      expect(await read("user")).toEqual({ version: 1, sample: { limit: 1 }, features: { mine: true, review: false } });
      await writer().acceptFlags([]);
      expect(await read("user")).toEqual({ version: 1, sample: { limit: 1 }, features: { mine: true } });
    });

    it("決めたフラグが無ければ、ファイルを作らない。同じ値を受け直しても、NDF に確かめ直さない", async () => {
      let checks = 0;
      const w = writer(() => ((checks += 1), ok()));
      await w.acceptFlags([]);
      await expect(read("user")).rejects.toThrow();
      await w.acceptFlags([flag("digest", false)]);
      await w.acceptFlags([flag("digest", false)]);
      expect(await read("user")).toEqual({ version: 1, features: { digest: false } });
      expect(checks).toBe(1);
    });

    it("NDF が断った中身は書かず、変わるまで確かめ直さない。今だけ確かめられなければ、次に試し直す", async () => {
      let answer = DOWN;
      let checks = 0;
      const w = writer(() => ((checks += 1), answer));
      await w.acceptFlags([flag("digest", true)]);
      answer = refused("features.digest の形が違う");
      await w.acceptFlags([flag("digest", true)]);
      await w.acceptFlags([flag("digest", true)]);
      expect(checks).toBe(2);
      await expect(read("user")).rejects.toThrow();
    });

    // NOTE: 現状固定（#3712 のリファクタリングの前）。根拠は仕様でなく今の出力
    it("確かめている間に PC で書き換わったら書かず、次に試し直す（現状固定）", async () => {
      let first = true;
      const w = writer(async () => {
        if (first) await put("user", '{"version":1,"sample":{"limit":2}}');
        first = false;
        return ok();
      });
      await w.acceptFlags([flag("digest", true)]);
      expect(await read("user")).toEqual({ version: 1, sample: { limit: 2 } });
      await w.acceptFlags([flag("digest", true)]);
      expect(await read("user")).toEqual({ version: 1, sample: { limit: 2 }, features: { digest: true } });
    });

    it("断られたときと、変更を試せずに投げたときに知らせ、投げてもフラグは書く（現状固定）", async () => {
      let problems = 0;
      let results = 0;
      const made = (answer: CommandResult, broken: boolean) =>
        createNdfSettingsWriter({
          flagNamesPath: join(home, "ndf-flag-names.json"),
          pathOf: path,
          runnerOf: async (files) => {
            if (broken && Object.keys(files).length === 0) throw new Error("作り物の失敗");
            return async (command) => (command === "schema" ? SCHEMA : answer);
          },
          onResult: () => void (results += 1),
          onProblem: () => void (problems += 1),
        });
      await made(refused("features.digest の形が違う"), false).acceptFlags([flag("digest", true)]);
      expect([problems, results]).toEqual([1, 0]);
      const w = made(ok(), true);
      await Promise.all([w.accept({ user: null, changes: [change()] }), w.acceptFlags([flag("digest", true)])]);
      expect([problems, results]).toEqual([2, 1]);
      expect(await read("user")).toEqual({ version: 1, features: { digest: true } });
    });

    it("ユーザーの設定の変更と続けて届いても、どちらも書く", async () => {
      const w = writer();
      await Promise.all([w.accept({ user: null, changes: [change()] }), w.acceptFlags([flag("digest", false)]), w.accept({ user: null, changes: [] })]);
      expect(await read("pc")).toMatchObject({ sample: { limit: 8 } });
      expect(await read("user")).toEqual({ version: 1, features: { digest: false } });
    });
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
