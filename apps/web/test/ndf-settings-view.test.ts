import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import type { SessionFeed } from "../src/screens/local/session-feed.ts";
import { blockedOf, type Change, type Changes, changesAt, currentOf, defaultPlace, draftOf, groupsOf, jsonOfDraft, latestChange, latestPull, matchesQuery, type NdfPlace, placesOf, type Pull, rangeText, repositoryValueOf, rowsOfReading, type SettingRow, statusOf, valueOfScope, valueText, withDraft } from "../src/screens/ndf-settings-view.ts";

// ndf設定（R23）の見る場所と行の組み立て（#752）

type Reading = ListRow<"ndf_settings.list">;

const t = createTranslator("ja");
const REPO = { projectId: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011", name: "acme/web" };
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";

describe("見る場所", () => {
  const feed = {
    machines: [
      {
        machine_id: "mch_a",
        name: "acme-pc",
        state: "online",
        paused: false,
        places: [
          { container_id: SES, container_name: null, state: "running" },
          { container_id: "dev-0", container_name: "acme-dev", state: "running" },
          { container_id: "dev-1", container_name: null, state: "removed" },
        ],
      },
      { machine_id: "mch_b", name: "acme-note", state: "offline", paused: false, places: [] },
    ],
    containers: [
      { machine_id: "mch_a", session_id: SES, project_id: REPO.projectId, repository: "acme/web", name: "画面の直し", state: "stopped", consultation: null },
      { machine_id: "mch_b", session_id: "ses_b", project_id: REPO.projectId, repository: "acme/notes", name: "相談", state: "running", consultation: { theme_id: "thm_a", web: false } },
    ],
    rows: [],
  } as unknown as SessionFeed;

  it("マシンごとに、セッション・削除していない開発コンテナ・「PC だけ」を並べ、今の値を読めるかを持つ", () => {
    expect(placesOf(feed).map((p) => [p.id, p.kind, p.name, p.live])).toEqual([
      [`mch_a/${SES}`, "session", "画面の直し（acme/web）", false],
      ["mch_a/dev-0", "dev", "acme-dev", true],
      ["mch_a/pc", "pc", "", true],
      ["mch_b/ses_b", "session", "相談（acme/notes）", false],
      ["mch_b/pc", "pc", "", false],
    ]);
    // リポジトリを変えられるのは、相談でないセッションだけ
    expect(placesOf(feed).flatMap((p) => (p.repository === null ? [] : [[p.id, p.repository]]))).toEqual([[`mch_a/${SES}`, REPO]]);
  });
  it("最初は最後に開いたセッションを出し、一覧に無ければ先頭を出す", () => {
    const places = placesOf(feed);
    expect(defaultPlace(places, "mch_a/dev-0")?.id).toBe("mch_a/dev-0");
    expect(defaultPlace(places, "mch_x/ses_x")?.id).toBe(`mch_a/${SES}`);
    expect(defaultPlace([], null)).toBeNull();
  });
});

describe("行の組み立て", () => {
  const definition = { key: "flow.turns", description: "直す回数", description_en: "Fix rounds", unit: "回", class: "normal", scopes: ["user", "repo"], pending: true };
  const value = { key: "flow.turns", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", merged: [], unused: [{ scope: "repo", value: "5", path: ".ndf/config.toml", reason: "overridden" }] };
  const reading = { values: [value, { ...value, key: "new.key", unused: [] }], definitions: [definition] } as unknown as Reading;
  const [row, unknown] = rowsOfReading(reading, "ja");

  it("効いている値と決めたスコープはそのままで、説明・単位・値の無いスコープを定義から足す", () => {
    expect(row).toMatchObject({ scope: "user", value: "3", description: "直す回数", unit: "回", pending: true, empty: [{ scope: "pc", allowed: false }, { scope: "container", allowed: false }] });
    expect(rowsOfReading(reading, "en")[0]?.description).toBe("Fix rounds");
    // 定義に無いキーも、値は出す
    expect(unknown).toMatchObject({ key: "new.key", value: "3", description: "", empty: [] });
  });
  it("選んだスコープの値は、使わなかった値からも引く", () => {
    expect([valueOfScope(row!, "user")?.value, valueOfScope(row!, "repo")?.value, valueOfScope(row!, "pc")]).toEqual(["3", "5", null]);
  });
  it("キーの最初の語でまとめ、キーと説明の語で探す", () => {
    expect(groupsOf([row!, unknown!]).map((g) => [g.group, g.rows.length])).toEqual([
      ["flow", 1],
      ["new", 1],
    ]);
    expect([matchesQuery(row!, "FLOW 回数"), matchesQuery(row!, "flow 無い語"), matchesQuery(row!, "")]).toEqual([true, false, true]);
  });
});

describe("値の表示", () => {
  it.each([
    ['"codex"', null, "codex"],
    ["true", null, "オン"],
    ["false", null, "オフ"],
    ["null", "回", "なし"],
    ["12000", "トークン", "12,000 トークン"],
    ["0.75", null, "0.75"],
    ['["a","b"]', "件", '["a","b"]'],
  ])("%s（単位 %s）は %s", (value, unit, text) => {
    expect(valueText(t, { value }, unit)).toBe(text);
  });
  it("送られなかった値は、値があることだけを出す", () => {
    expect(valueText(t, { value: null, omitted: "command" }, null)).toBe("設定あり（値は表示しません）");
    expect(valueText(t, { value: null, omitted: "too_large" }, null)).toBe("設定あり（大きいため表示しません）");
  });
});

describe("変更できるか", () => {
  const definition = { key: "flow.turns", class: "normal", scopes: ["user", "pc", "container", "repo"], pending: false, settable: true, rule: { type: "integer" } };
  const blocked = (over: object | null, scope: "user" | "pc" | "container" | "repo" = "pc", container: string = SES, writable: boolean | null = null, repository: NdfPlace["repository"] = null) => blockedOf({ definition: over === null ? undefined : { ...definition, ...over } } as unknown as SettingRow, scope, { container, repository }, writable === null ? null : { container_writable: writable, repository_writable: writable });

  it("ふつうの区分で、欄を作れて、そのスコープに置けるキーだけを変えられる。ほかは理由を返す", () => {
    expect(blocked({})).toBeNull();
    expect(blocked({}, "user")).toBeNull();
    expect([blocked({}, "repo"), blocked({}, "repo", SES, true, REPO), blocked({}, "repo", SES, false, REPO)]).toEqual(["noRepository", null, "runtimeRepository"]);
    expect(blocked({ scopes: ["repo"] })).toBe("notAllowed");
    expect(blocked({ managed: "concurrency" }, "container")).toBe("managed");
    expect(blocked({ pending: true })).toBe("pending");
    expect(blocked({ settable: undefined })).toBe("runtime");
    expect(blocked({ class: "guard" })).toBe("class");
    // 版が古くても、見る場所にリポジトリやコンテナが無くても、キーの性質の理由を先に返す
    expect([blocked({ class: "command", settable: undefined }), blocked({ class: "guard" }, "repo"), blocked({ settable: false }, "container", "pc")]).toEqual(["class", "class", "form"]);
    expect(blocked({ class: "brand_new" })).toBe("class");
    expect(blocked({ settable: false })).toBe("form");
    expect(blocked({ rule: undefined })).toBe("form");
    expect(blocked(null)).toBe("unknown");
  });

  it("コンテナの値は、コンテナを見ていて、nd ランタイムが受け取れる版のときに変えられる", () => {
    expect([blocked({}, "container", SES, true), blocked({}, "container", "pc", true), blocked({}, "container", SES, false), blocked({}, "pc", SES, false)]).toEqual([null, "noContainer", "runtimeContainer", null]);
  });
});

describe("入力欄", () => {
  it("欄の文と値を、型ごとに行き来する。空と、数でない文は値にしない", () => {
    expect([draftOf({ type: "string" }, '"a b"'), draftOf({ type: "integer" }, "300000"), draftOf({ type: "boolean" }, "true"), draftOf({ type: "string", enum: ["low"] }, '"low"'), draftOf({ type: "integer" }, null)]).toEqual(["a b", "300000", "true", '"low"', ""]);
    expect([jsonOfDraft({ type: "string" }, "12"), jsonOfDraft({ type: "integer" }, " 12 "), jsonOfDraft({ type: "boolean" }, "false"), jsonOfDraft({ type: "string", enum: ["low"] }, '"low"')]).toEqual(['"12"', "12", "false", '"low"']);
    expect([jsonOfDraft({ type: "integer" }, ""), jsonOfDraft({ type: "integer" }, "12回")]).toEqual([null, null]);
  });
  it("範囲は、決めてある端だけを出す", () => {
    expect(rangeText(t, { type: "integer", minimum: 1, maximum: 9 })).toBe("1 以上、9 以下");
    expect(rangeText(t, { type: "number", exclusiveMinimum: 0, maximum: Number.MAX_VALUE })).toBe("0 より大きい");
    expect(rangeText(t, { type: "string" })).toBe("");
  });
});

describe("変更の様子", () => {
  const READ = "2026-01-02T00:10:00.000Z";
  const change = (over: Partial<Change> = {}): Change => ({ change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000c001", scope: "pc", place: null, key: "flow.turns", value: "8", state: "applied", current: null, text: "", delivered: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:05:00.000Z", ...over }) as Change;
  const changesOf = (changes: Change[], user_values: Changes["user_values"] = []): Changes => ({ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", container_writable: true, repository_writable: true, user_values, user_problems: [], changes, pulls: [] }) as Changes;

  it("見ている場所の値が、PC へ書いた後に届いて、初めて反映済みになる", () => {
    expect(statusOf(change(), READ)).toBe("done");
    expect(statusOf(change({ updated_at: "2026-01-02T00:11:00.000Z" }), READ)).toBe("waiting");
    expect(statusOf(change({ state: "handed" }), READ)).toBe("waiting");
    expect(statusOf(change({ state: "conflict" }), READ)).toBe("conflict");
    // ユーザーの変更は、この PC が受け取った時刻で見る
    expect(statusOf(change({ scope: "user", delivered: { done: 1, total: 2, here_at: null } }), READ)).toBe("waiting");
    expect(statusOf(change({ scope: "user", delivered: { done: 2, total: 2, here_at: "2026-01-02T00:06:00.000Z" } }), READ)).toBe("done");
    // 新しい変更は、その値を読み直すまで反映前（#967）
    expect(statusOf(change({ scope: "user", delivered: { done: 2, total: 2, here_at: "2026-01-02T00:11:00.000Z" } }), READ)).toBe("waiting");
  });

  it("見ていた値は、ユーザーは nd-factory の値、所有PC は届いた値か、書き終えてまだ届いていない値にする", () => {
    const row = { key: "flow.turns", scope: "pc", value: "5", unused: [{ scope: "user", value: "3" }] } as unknown as SettingRow;
    expect(currentOf(row, "user", changesOf([]), READ)).toBeNull();
    expect(currentOf(row, "user", changesOf([], [{ key: "flow.turns", value: "4" }]), READ)).toBe("4");
    expect(currentOf(row, "pc", changesOf([]), READ)).toBe("5");
    expect(currentOf(row, "pc", changesOf([change({ updated_at: "2026-01-02T00:11:00.000Z" })]), READ)).toBe("8");
    expect(currentOf(row, "pc", changesOf([change({ state: "pending" })]), READ)).toBe("5");
  });

  it("ほかのコンテナの変更は、見ている場所の変更に数えない", () => {
    const here = change({ scope: "container", place: SES, value: "1" });
    const all = changesOf([change({ scope: "container", place: "dev-0" }), here, change()]);
    expect(latestChange(changesAt(all, { container: SES, repository: null }), "container", "flow.turns")).toBe(here);
    expect(changesAt(all, { container: "pc", repository: null }).changes.map((c) => c.scope)).toEqual(["pc"]);
  });

  it("行に出す変更は、同じスコープとキーの新しいもの。取り下げたものは除く", () => {
    const old = change({ value: "7" });
    expect(latestChange(changesOf([change({ state: "withdrawn" }), old]), "pc", "flow.turns")).toBe(old);
    expect(latestChange(changesOf([old]), "user", "flow.turns")).toBeUndefined();
  });
});

describe("リポジトリの変更", () => {
  const pull = (over: Partial<Pull>): Pull => ({ change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000c001", repository: "acme/Web", changes: [{ key: "flow.turns", value: "8" }], state: "open", number: 42, conflicts: [], problem: null, text: "", created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", ...over }) as Pull;
  const changesOf = (pulls: Pull[]) => ({ changes: [], pulls }) as unknown as Changes;
  const row = { key: "flow.turns", scope: "repo", value: "5", unused: [] } as unknown as SettingRow;

  it("今の値は、開いている Pull Request の値、無ければリポジトリのファイルの値にする", () => {
    expect(repositoryValueOf(row, changesOf([]))).toBe("5");
    expect(repositoryValueOf(row, changesOf([pull({})]))).toBe("8");
    expect(repositoryValueOf(row, changesOf([pull({ changes: [{ key: "flow.turns", value: null }] })]))).toBeNull();
    // 後の変更が作れなくても、前の Pull Request は開いている
    expect(repositoryValueOf(row, changesOf([pull({ state: "conflict", changes: [{ key: "flow.turns", value: "9" }] }), pull({})]))).toBe("8");
    for (const state of ["merged", "closed", "failed", "withdrawn", "expired"] as const) expect(repositoryValueOf(row, changesOf([pull({ state })]))).toBe("5");
  });

  it("行に出すのは、このキーを含む新しいもの。見ているリポジトリのものだけで、取り下げたものは除く", () => {
    const mine = pull({});
    const all = changesOf([pull({ state: "withdrawn" }), pull({ changes: [{ key: "other", value: "1" }] }), mine, pull({ repository: "acme/api" })]);
    expect(latestPull(all, "flow.turns")).toBe(mine);
    expect(changesAt(all, { container: SES, repository: REPO }).pulls).toHaveLength(3);
    expect(changesAt(all, { container: "pc", repository: null }).pulls).toEqual([]);
  });

  it("変更をためる。見ていた値に戻したら外す", () => {
    const one = withDraft({}, "flow.turns", "8", "5");
    expect(withDraft(one, "flow.mode", null, '"low"')).toEqual({ "flow.turns": { value: "8", expected: "5" }, "flow.mode": { value: null, expected: '"low"' } });
    expect(withDraft(one, "flow.turns", "5", "5")).toEqual({});
  });
});
