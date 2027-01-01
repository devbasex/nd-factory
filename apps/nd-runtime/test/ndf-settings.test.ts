import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { NDF_SCOPES_MAX, NDF_SETTINGS_MAX } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "../src/command.ts";
import { createNdfSettingsReader, devSettingsRunner, readNdfSettings, pcSettingsRunner, readPcSettings, sessionSettingsReceiver, type SettingsCommand, type SettingsQuery, type SettingsPlace, type SettingsRunner, shortPath } from "../src/ndf-settings.ts";

// NDF の設定の読み方と、読む時（docs/nd-factory/detail/ndf-settings.md）。キーの名前と値は作り物

const SECRET = `ghp_${"A1b2".repeat(9)}`;
const ok = (body: unknown): CommandResult => ({ code: 0, stdout: `${JSON.stringify(body)}\n`, stderr: "" });
const metrics = { format: 1, ndf_version: "12.3.19", revisions: {} };
const define = (key: string, over: object = {}) => ({ kind: "setting-definition", key, type: "integer", description: `${key} の説明`, default: 5, scopes: ["user", "pc", "repo"], merge: "override", applies: "now", class: "normal", settable: true, pending: false, ...over });
const SCHEMA = ok({ status: "ok", items: [define("sample.limit", { unit: "件", description_en: "Sample limit" }), define("sample.hook", { class: "command" }), define("sample.mode", { class: "guard" }), define("sample.next", { class: "brand_new" }), define("sample.channel")], metrics });
const value = (key: string, over: object = {}) => ({ kind: "setting", key, value: 5, scope: "default", applies: "now", pending: false, unused: [], ...over });
const LIST = ok({
  status: "ok",
  items: [
    value("sample.limit", { value: 3, scope: "pc", path: "/home/ops/.config/ndf/settings/pc.json", unused: [{ scope: "default", value: 5, reason: "overridden" }] }),
    value("sample.hook", { value: ["sh", "deploy.sh"], scope: "repo", path: ".ndf/project.json", unused: [{ scope: "user", value: "x", path: "/home/ops/.config/ndf/settings/user.json", reason: "scope_not_allowed" }] }),
    value("sample.mode", { value: "ask", scope: "local", path: "/work/acme-app/.ndf/settings.local.json" }),
    value("sample.next", { value: "new" }),
    value("sample.channel", { value: { to: SECRET }, scope: "launch", path: "SAMPLE_CHANNEL" }),
    { kind: "unknown-setting", key: "future.key", scope: "user", path: "/home/ops/.config/ndf/settings/user.json", reason: "unknown_key" },
  ],
  metrics,
});
const INVALID = { code: 2, stdout: `${JSON.stringify({ status: "stopped", items: [], metrics: {}, cause: { kind: "invalid", detail: "/home/ops/.config/ndf/settings/pc.json を JSON として読めない" } })}\n`, stderr: "" };
const FAILED: CommandResult = { code: 1, stdout: "", stderr: "container is not running" };
const runner = (answers: Partial<Record<SettingsQuery, CommandResult>>): { run: SettingsRunner; calls: SettingsQuery[] } => {
  const calls: SettingsQuery[] = [];
  return { calls, run: async (command) => (calls.push(command), answers[command] ?? FAILED) };
};

describe("readNdfSettings", () => {
  it("効いている値・決めたスコープ・使わなかった値を、NDF の答えのまま返す。パスは利用者と作業場所の名前を含まない形にする", async () => {
    const { run, calls } = runner({ list: LIST, schema: SCHEMA });
    const read = await readNdfSettings(run, null);
    expect(read?.reading).toMatchObject({ ndf_version: "12.3.19", problem: null, unknown: [{ key: "future.key", scope: "user", path: "~/.config/ndf/settings/user.json" }] });
    expect(read?.reading.values[0]).toEqual({ key: "sample.limit", scope: "pc", path: "~/.config/ndf/settings/pc.json", value: "3", merged: [], unused: [{ scope: "default", path: null, value: "5", reason: "overridden" }] });
    expect(read?.reading.values[2]).toMatchObject({ scope: "local", path: ".ndf/settings.local.json", value: '"ask"' });
    expect(read?.definitions?.items[0]).toEqual({ key: "sample.limit", description: "sample.limit の説明", description_en: "Sample limit", unit: "件", class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "integer" } });
    expect(JSON.stringify(read)).not.toMatch(/ops|acme/);
    // 同じ版の定義は読み直さない
    calls.length = 0;
    const again = await readNdfSettings(run, read?.definitions ?? null);
    expect(calls).not.toContain("schema");
    expect(again?.reading.definitions_digest).toBe(read?.definitions?.digest);
  });

  it("値を消した後に効く値は、そのスコープのファイルを除いて NDF に読ませる。書いてあるスコープのぶんだけ読み、読めなければ付けない", async () => {
    const without = ok({ status: "ok", items: [value("sample.limit", { value: 7, scope: "user", path: "/tmp/x/ndf/settings/user.json" }), value("sample.hook", { value: "x" })], metrics });
    const { run } = runner({ list: LIST, schema: SCHEMA, "without-pc": without });
    const values = (await readNdfSettings(run, null))?.reading.values ?? [];
    expect(values[0]?.after_removal).toMatchObject([{ removed: "pc", scope: "user", value: "7" }]);
    // 所有PC に書いていないキーと、読めなかったユーザーのぶん
    expect(values.slice(1).some((v) => "after_removal" in v)).toBe(false);
    const plain = runner({ list: ok({ status: "ok", items: [value("sample.limit")], metrics }), schema: SCHEMA });
    await readNdfSettings(plain.run, null);
    expect(plain.calls.filter((c) => c.startsWith("without"))).toEqual([]);
  });

  it("廃止したコンテナのスコープに残る値は、NDF の答えのまま使わないキーとして送り、消した後の値を読まない", async () => {
    const list = ok({
      status: "ok",
      items: [
        // 前の NDF はコンテナの値を効かせる。新しい NDF は、使わないキー（scope_retired）として返す
        value("sample.limit", { value: 4, scope: "container", path: "/home/ops/.config/ndf/settings/container.json" }),
        { kind: "unknown-setting", key: "sample.mode", scope: "container", path: "/home/ops/.config/ndf/settings/container.json", reason: "scope_retired" },
      ],
      metrics,
    });
    const { run, calls } = runner({ list, schema: SCHEMA });
    const read = await readNdfSettings(run, null);
    expect(read?.reading.unknown).toEqual([{ key: "sample.mode", scope: "container", path: "~/.config/ndf/settings/container.json" }]);
    expect(read?.reading.values[0]).toMatchObject({ key: "sample.limit", scope: "container", value: "4" });
    expect(read?.reading.values[0]).not.toHaveProperty("after_removal");
    expect(calls.filter((c) => c.startsWith("without"))).toEqual([]);
  });

  it("フロントの 1 つの欄で確かめられる形だけを、値の形として送る。同時実行の上限は、ほかの仕組みが決めると付ける", async () => {
    const items = [define("sample.pick", { type: "string", enum: ["a", "b"] }), define("sample.range", { minimum: 1, maximum: 9 }), define("sample.list", { type: "array" }), define("sample.any", { anyOf: [{ minimum: 1 }] }), define("sample.fixed", { settable: false }), define("queue.concurrency")];
    const read = await readNdfSettings(runner({ list: LIST, schema: ok({ items, metrics }) }).run, null);
    const of = (key: string) => read?.definitions?.items.find((d) => d.key === key);
    expect(of("sample.pick")?.rule).toEqual({ type: "string", enum: ["a", "b"] });
    expect(of("sample.range")?.rule).toEqual({ type: "integer", minimum: 1, maximum: 9 });
    expect(of("sample.list")?.rule).toBeUndefined();
    expect(of("sample.any")?.rule).toBeUndefined();
    expect(of("sample.fixed")?.settable).toBe(false);
    expect(of("queue.concurrency")?.managed).toBe("concurrency");
  });

  it("実行の中身を決める区分と知らない区分の値は送らず、ほかの値の秘密の形は伏せる", async () => {
    const read = await readNdfSettings(runner({ list: LIST, schema: SCHEMA }).run, null);
    const of = (key: string) => read?.reading.values.find((v) => v.key === key);
    expect(of("sample.hook")).toMatchObject({ scope: "repo", value: null, omitted: "command", path: ".ndf/project.json", unused: [{ value: null, omitted: "command", reason: "scope_not_allowed" }] });
    expect(of("sample.next")).toMatchObject({ value: null, omitted: "command" });
    expect(of("sample.channel")).toMatchObject({ value: '{"to":"[redacted]"}', path: "SAMPLE_CHANNEL" });
    expect(JSON.stringify(read)).not.toMatch(new RegExp(`${SECRET}|deploy`));
  });

  it("大きすぎる値は送らない。全体が 1 行に収まらなければ、値の上限を下げる", async () => {
    const big = (length: number, count: number) => ok({ items: Array.from({ length: count }, (_, i) => value(`sample.k${i}`, { value: "x".repeat(length) })), metrics });
    const schema = ok({ items: Array.from({ length: 400 }, (_, i) => define(`sample.k${i}`)), metrics });
    const one = await readNdfSettings(runner({ list: big(5_000, 1), schema }).run, null);
    expect(one?.reading.values).toMatchObject([{ value: null, omitted: "too_large" }]);
    const many = await readNdfSettings(runner({ list: big(3_000, 400), schema }).run, null);
    expect(many?.reading.values).toHaveLength(400);
    expect(Buffer.byteLength(JSON.stringify(many?.reading))).toBeLessThan(350_000);
  });

  describe("上限で切った一覧の残りの数", () => {
    const many = <T>(length: number, of: (i: number) => T): T[] => Array.from({ length }, (_, i) => of(i));
    const scopes = (length: number) => many(length, (i) => `scope${i}`);
    const readWith = async (settings: number, scopeCount: number) => {
      const unused = scopes(scopeCount).map((scope) => ({ scope, value: 1, reason: "overridden" }));
      const list = ok({ items: [...many(settings, (i) => value(`sample.k${i}`, { merged: scopes(scopeCount), unused })), ...many(settings, (i) => ({ kind: "unknown-setting", key: `old.k${i}`, scope: "user", path: null }))], metrics });
      const schema = ok({ items: many(settings, (i) => define(`sample.k${i}`, { scopes: scopes(scopeCount) })), metrics });
      return readNdfSettings(runner({ list, schema }).run, null);
    };

    it("上限を超えた分の数を、定義・値・知らないキーと、キーごとのスコープ・重ねたスコープ・使わなかった値に付ける", async () => {
      const read = await readWith(NDF_SETTINGS_MAX + 2, NDF_SCOPES_MAX + 1);
      expect(read?.reading.rest).toEqual({ definitions: 2, values: 2, unknown: 2 });
      expect([read?.reading.values.length, read?.reading.unknown.length, read?.definitions?.items.length]).toEqual([NDF_SETTINGS_MAX, NDF_SETTINGS_MAX, NDF_SETTINGS_MAX]);
      expect(read?.reading.values[0]?.rest).toEqual({ merged: 1, unused: 1 });
      expect(read?.definitions?.items[0]?.scopes_rest).toBe(1);
    });

    it("上限ちょうどなら付けない", async () => {
      const read = await readWith(NDF_SETTINGS_MAX, NDF_SCOPES_MAX);
      expect(read?.reading.values).toHaveLength(NDF_SETTINGS_MAX);
      expect(read?.reading).not.toHaveProperty("rest");
      expect(read?.reading.values[0]).not.toHaveProperty("rest");
      expect(read?.definitions?.items[0]).not.toHaveProperty("scopes_rest");
    });

    it("前に読んだ定義を使うときも、定義の残りの数を付ける", async () => {
      const first = await readWith(NDF_SETTINGS_MAX + 2, 1);
      const again = await readNdfSettings(runner({ list: LIST }).run, first?.definitions ?? null);
      expect(again?.reading.rest).toEqual({ definitions: 2 });
    });
  });

  it.each<[string, Partial<Record<SettingsCommand, CommandResult>>, object | null]>([
    ["settings を知らない前の NDF", { list: INVALID, schema: INVALID, version: { code: 0, stdout: "ndf 12.2.9\n", stderr: "" } }, { ndf_version: "12.2.9", problem: { code: "unsupported", text: "" } }],
    ["設定のファイルが壊れている", { list: INVALID, schema: SCHEMA }, { ndf_version: "12.3.19", problem: { code: "unreadable", text: "~/.config/ndf/settings/pc.json を JSON として読めない" } }],
    ["知らない出力の形", { list: ok({ items: [], metrics: { format: 2, ndf_version: "13.0.0" } }) }, { ndf_version: "13.0.0", problem: { code: "format_unknown", text: "" } }],
    ["NDF が無い", { list: { code: 127, stdout: "", stderr: "" } }, { ndf_version: null, problem: { code: "ndf_missing", text: "" } }],
    ["今だけ読めない", { list: FAILED }, null],
    ["形の崩れた出力", { list: { code: 0, stdout: "oops", stderr: "" } }, null],
  ])("%s", async (_name, answers, expected) => {
    const read = await readNdfSettings(runner(answers).run, null);
    if (expected === null) expect(read).toBeNull();
    else expect(read?.reading).toMatchObject({ ...expected, values: [], definitions_digest: null });
  });

  it("パスのほかの文は変えない", () => {
    expect(shortPath("/work/acme-app/.ndf/project.json の a/b は形が違う")).toBe(".ndf/project.json の a/b は形が違う");
  });
});

it("開発コンテナでは、PATH に無ければプラグインの置き場の ndf を使い、どこにも無ければ 127 で終わる", async () => {
  const calls: string[][] = [];
  await devSettingsRunner(async (args) => (calls.push([...args]), FAILED), "d1")("list");
  expect(calls[0]?.slice(0, 4)).toEqual(["exec", "d1", "sh", "-c"]);
  expect(calls[0]?.slice(5)).toEqual(["sh", "settings", "list"]);
  expect(calls[0]?.[4]).toContain("plugins/cache/ai-plugins/ndf");
});

it("PC の設定のファイルは、あるものだけを中身のまま渡す。XDG_CONFIG_HOME に従う", async () => {
  const home = await mkdtemp(join(tmpdir(), "nd-settings-"));
  try {
    expect(await readPcSettings({}, home)).toEqual({});
    for (const [dir, text] of [[join(home, ".config"), '{"version":1}'], [join(home, "xdg"), "{bad"]] as const) {
      await mkdir(join(dir, "ndf", "settings"), { recursive: true });
      await writeFile(join(dir, "ndf", "settings", "pc.json"), text);
    }
    expect(await readPcSettings({}, home)).toEqual({ pc: '{"version":1}' });
    expect(await readPcSettings({ XDG_CONFIG_HOME: join(home, "xdg") }, home)).toEqual({ pc: "{bad" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("「PC だけ」で消した後の値を読むときは、そのスコープの中身を渡さない。コンテナへは、スコープごとに全体を標準入力で渡す", async () => {
  const calls: { args: readonly string[]; input: string | undefined }[] = [];
  const docker = async (args: readonly string[], opts?: { input?: string }): Promise<CommandResult> => (calls.push({ args, input: opts?.input }), FAILED);
  const run = pcSettingsRunner(docker, (command) => ["run", command], { user: "U", pc: "P" });
  await run("list");
  await run("without-pc");
  expect(calls).toEqual([
    { args: ["run", "list"], input: '{"user":"U","pc":"P"}' },
    { args: ["run", "list"], input: '{"user":"U"}' },
  ]);
  await sessionSettingsReceiver(docker, "c1")("user", "U");
  expect(calls[2]?.input).toBe("U");
  expect(calls[2]?.args.slice(0, 5)).toEqual(["exec", "--interactive", "c1", "sh", "-c"]);
  expect(calls[2]?.args.slice(7)).toEqual(["settings", "receive", "--scope", "user", "--by", "nd-factory"]);
});

it("リポジトリの値を消した後に効く値は、この作業場所だけの値を残し、ほかの .ndf/ を除いた一時の git のリポジトリで読む", async () => {
  const work = await mkdtemp(join(tmpdir(), "nd-without-repo-"));
  try {
    for (const dir of ["bin", "repo/.ndf"]) await mkdir(join(work, dir), { recursive: true });
    for (const name of ["settings.json", "settings.local.json"]) await writeFile(join(work, "repo/.ndf", name), "{}");
    await writeFile(join(work, "bin/ndf"), '#!/bin/sh\nprintf "%s | %s | %s" "$*" "$(ls .ndf | tr "\\n" " ")" "$(git rev-parse --show-prefix)"\n', { mode: 0o755 });
    const run = promisify(execFile);
    const docker = async (args: readonly string[]): Promise<CommandResult> => ({ code: 0, stderr: "", stdout: (await run("sh", args.slice(3), { cwd: join(work, "repo"), env: { HOME: work, PATH: `${join(work, "bin")}:${process.env["PATH"] ?? ""}` } })).stdout });
    expect((await devSettingsRunner(docker, "c1")("without-repo")).stdout).toBe("settings list | settings.local.json  | ");
    expect(await readdir(join(work, "repo/.ndf"))).toHaveLength(2);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

describe("createNdfSettingsReader", () => {
  const setup = () => {
    const at = { ms: 1_000_000 };
    const reads: string[] = [];
    const answers = { list: LIST };
    const reader = createNdfSettingsReader({ onReading: () => undefined, onProblem: () => undefined });
    const place = (name: string, stamp = ""): SettingsPlace => ({ place: name, stamp, run: async (command) => (command === "list" ? (reads.push(name), answers.list) : SCHEMA) });
    const poll = async (places: SettingsPlace[], viewed: string | null = null): Promise<string[]> => {
      reads.length = 0;
      reader.poll(places, viewed, at.ms);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return [...reads];
    };
    return { at, reader, place, poll, answers };
  };

  it("1 回は読み、その後は見ている場所だけを 1 分ごとに読み直す。見ている場所を先に読む", async () => {
    const s = setup();
    const places = [s.place("a"), s.place("b")];
    expect(await s.poll(places, "b")).toEqual(["b", "a"]);
    expect(await s.poll(places, "b")).toEqual([]);
    s.at.ms += 60_000;
    expect(await s.poll(places, "b")).toEqual(["b"]);
    s.at.ms += 60_000;
    expect(await s.poll(places)).toEqual([]);
  });

  it("読めた後に PC の設定が変わったら、間隔を待たずに読み直す", async () => {
    const s = setup();
    await s.poll([s.place("pc", "1")]);
    expect(await s.poll([s.place("pc", "1")], "pc")).toEqual([]);
    expect(await s.poll([s.place("pc", "2")])).toEqual(["pc"]);
  });

  it("設定のファイルが変わったときと、止めた場所が動き出したときは、見ていなくても読み直す", async () => {
    const s = setup();
    await s.poll([s.place("pc", "1"), s.place("a")]);
    s.at.ms += 60_000;
    expect(await s.poll([s.place("pc", "2")])).toEqual(["pc"]);
    expect(await s.poll([s.place("pc", "2"), s.place("a")])).toEqual(["a"]);
  });

  it("読めなかったときは何も送らず、次の間隔で読み直す", async () => {
    const s = setup();
    s.answers.list = FAILED;
    expect(await s.poll([s.place("a")])).toEqual(["a"]);
    expect(s.reader.due()).toBeNull();
    expect(await s.poll([s.place("a")])).toEqual([]);
    s.at.ms += 60_000;
    s.answers.list = LIST;
    expect(await s.poll([s.place("a")])).toEqual(["a"]);
    expect(s.reader.due()?.reading).toMatchObject({ place: "a", read_at: new Date(s.at.ms).toISOString() });
  });

  it("定義を求められたら、同じ読み取りを本体と一緒に送り直す。サーバーが知らない場所は、間を置いて読み直す", async () => {
    const s = setup();
    await s.poll([s.place("a")]);
    const first = s.reader.due();
    if (first === null) throw new Error("読み取りが無い");
    expect(first.definitions).toBeUndefined();
    s.reader.sent(first, { result: "recorded", definitions_wanted: true });
    const second = s.reader.due();
    if (second === null) throw new Error("送り直しが無い");
    expect(second).toEqual({ reading: first.reading, definitions: expect.arrayContaining([expect.objectContaining({ key: "sample.limit" })]) });
    s.reader.sent(second, { result: "closed", definitions_wanted: false });
    expect(s.reader.due()).toBeNull();
    s.at.ms += 60_000;
    expect(await s.poll([s.place("a")])).toEqual(["a"]);
  });
});
