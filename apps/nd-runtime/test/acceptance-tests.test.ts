import { acceptanceTestsCreateRequest } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import type { AcceptanceList } from "@nd-factory/contracts/runtime-channel/queues";
import { acceptanceListsOf, type ListsRead, requestsOf } from "../src/acceptance-tests.ts";

// NDF の受け入れテストの行を、送る一覧にする（docs/nd-factory/detail/acceptance-tests.md の「nd ランタイムの読み取り」）

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const AT = "2026-12-26T00:00:00.000Z";
const idOf = (n: number): string => n.toString(16).padStart(16, "0");
/** NDF 12.19.0 の `metrics.acceptance_tests` の 1 件の形。値は作り物 */
const rowOf = (n: number, over: Record<string, unknown> = {}) => ({
  id: idOf(n),
  repo: "/work/web",
  repo_name: "acme/web",
  issue: n,
  url: `https://github.com/acme/web/issues/${n}`,
  title: `作業 ${n}`,
  origin_issue: n,
  text: `確認すること ${n}`,
  place: "スマートフォン",
  os: null,
  detail: null,
  steps: { open_at: "開く所", do: "すること", good: "よい状態" },
  procedure: null,
  wait: null,
  ...over,
});
const rowsOf = (count: number, over: Record<string, unknown> = {}, from = 1) => Array.from({ length: count }, (_, i) => rowOf(from + i, over));
const read = async (rows: readonly unknown[], over: Partial<ListsRead> = {}) => await acceptanceListsOf({ rows, readAt: AT, previous: [], githubOf: () => null, readAsked: async () => new Set(), ...over });
const listsOf = async (rows: readonly unknown[], over: Partial<ListsRead> = {}): Promise<AcceptanceList[]> => (await read(rows, over))?.lists ?? [];
const testIn = async (over: Record<string, unknown>) => (await listsOf([rowOf(1, over)]))[0]?.tests[0];
const idsOf = (list: AcceptanceList | undefined): string[] => list?.tests.map(({ test_id }) => test_id) ?? [];

describe("acceptanceListsOf", () => {
  it("手順・行える場所・手順書・待っているものと説明を写す", async () => {
    expect(await testIn({ place: "特定の OS の実機", os: "iPad", detail: "iPadOS 26", procedure: { path: "docs/test.md", heading: "通知" }, wait: { waiting_for: "arrival", note: "v2 が出ています" } })).toEqual({
      test_id: idOf(1),
      issue: 1,
      title: "作業 1",
      url: "https://github.com/acme/web/issues/1",
      check: "確認すること 1",
      environment: { place: "os_device", os: "ios", note: "iPadOS 26" },
      steps: { open: "開く所", do: "すること", expect: "よい状態" },
      document: { path: "docs/test.md", heading: "通知" },
      waiting: { for: "delivery", note: "v2 が出ています" },
      truncated: [],
    });
  });

  it("手順の無い行は、手順が無く、行える場所が書かれていないと分かる", async () => {
    expect(await testIn({ steps: null, place: null })).toMatchObject({ steps: null, environment: { place: "unspecified", os: null, note: null } });
  });

  it("OS と手順書の項目を持たない NDF 12.18.0 の行も読む", async () => {
    expect(await testIn({ os: undefined, procedure: undefined })).toMatchObject({ environment: { place: "phone", os: null }, document: null });
  });

  it("2,000 文字を超える欄は切って名前を添え、秘密の形は伏せる", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const test = await testIn({ text: "あ".repeat(2_001), steps: { open_at: secret, do: "い".repeat(2_000), good: "う".repeat(3_000) } });
    expect(test).toMatchObject({ check: "あ".repeat(2_000), steps: { do: "い".repeat(2_000), expect: "う".repeat(2_000) }, truncated: ["check", "expect"] });
    expect(JSON.stringify(test)).not.toContain(secret);
  });

  it("200 件を超えると先頭の 200 件と、全部の数と、全部を読む先を送る", async () => {
    const [list] = await listsOf(rowsOf(203));
    expect(list).toMatchObject({ total: 203, url: "https://github.com/acme/web/issues" });
    expect(idsOf(list)).toEqual(Array.from({ length: 200 }, (_, i) => idOf(i + 1)));
  });

  it("待っているものがある行は後ろに並べ、始められる行を先に入れる。全部の数には数えない", async () => {
    const [list] = await listsOf([...rowsOf(5, { wait: { waiting_for: "release", note: "v2 を待っています" } }), ...rowsOf(199, {}, 6)]);
    expect(list?.total).toBe(199);
    expect(list?.tests).toHaveLength(200);
    expect(list?.tests.map(({ waiting }) => waiting !== null).indexOf(true)).toBe(199);
  });

  it("リポジトリごとの一覧に分け、行を混ぜない", async () => {
    const api = { repo: "/work/api", repo_name: "acme/api", url: "https://github.com/acme/api/issues/2" };
    const lists = await listsOf([rowOf(1), rowOf(2, api), rowOf(3)]);
    expect(lists.map((list) => [list.github, list.url, idsOf(list)])).toEqual([
      ["acme/web", "https://github.com/acme/web/issues", [idOf(1), idOf(3)]],
      ["acme/api", "https://github.com/acme/api/issues", [idOf(2)]],
    ]);
  });

  it("要約値は、行が変われば変わり、読んだ時刻では変わらない", async () => {
    const digestOf = async (over: Record<string, unknown>, readAt = AT) => (await listsOf([rowOf(1, over)], { readAt }))[0]?.digest;
    expect(await digestOf({}, "2026-12-26T00:01:00.000Z")).toBe(await digestOf({}));
    expect(await digestOf({ steps: null })).not.toBe(await digestOf({}));
  });

  it("行の ID の検証依頼が回答を待つ間は、NDF の一覧から外れた行を残し、回答の後は外す", async () => {
    const previous = await listsOf(rowsOf(3));
    const rest = [rowOf(3)];
    expect(idsOf((await listsOf(rest, { previous, readAsked: async () => new Set([idOf(1)]) }))[0])).toEqual([idOf(1), idOf(3)]);
    expect(idsOf((await listsOf([], { previous, readAsked: async () => new Set([idOf(1)]) }))[0])).toEqual([idOf(1)]);
    expect(idsOf((await listsOf(rest, { previous }))[0])).toEqual([idOf(3)]);
  });

  it("外れた行の検証依頼を読めなければ、一覧を作らない", async () => {
    expect(await read([], { previous: await listsOf([rowOf(1)]), readAsked: async () => null })).toBeNull();
  });

  it("名前をまだ読めていないリポジトリは、前の一覧のままにする", async () => {
    const previous = await listsOf([rowOf(1)]);
    expect(await listsOf([rowOf(9, { repo_name: null, url: null })], { previous, githubOf: (path) => (path === "/work/web" ? "acme/web" : null) })).toEqual(previous);
  });

  it("形の合わない行は数え、ほかの行は送る", async () => {
    const result = await read([{ id: 1 }, rowOf(2, { url: "http://tickets.example.test/issues/2" }), rowOf(3)]);
    expect(result?.dropped).toBe(2);
    expect(idsOf(result?.lists[0])).toEqual([idOf(3)]);
  });
});

describe("requestsOf", () => {
  it("50 件ずつに分け、最後の要求にだけ、行の順の全部の ID を持つ見出しを添える", async () => {
    const [list] = await listsOf(rowsOf(120));
    const requests = requestsOf(SES, list!).map((request) => acceptanceTestsCreateRequest.parse(request));
    expect(requests.map(({ tests, heading }) => [tests.length, heading?.test_ids.length])).toEqual([[50, undefined], [50, undefined], [20, 120]]);
    expect(requests.flatMap(({ tests }) => tests.map(({ test_id }) => test_id))).toEqual(requests.at(-1)?.heading?.test_ids);
  });
});

describe("上限で切った一覧の、残りの数（#3687）", () => {
  it("待っているものがある行を切れば、その数を送る", async () => {
    const [list] = await listsOf([...rowsOf(5, { wait: { waiting_for: "release", note: null } }), ...rowsOf(198, {}, 6)]);
    expect(list).toMatchObject({ total: 198, waiting_rest: 3 });
    expect(requestsOf(SES, list!).at(-1)?.heading).toMatchObject({ waiting_rest: 3 });
  });

  it("リポジトリを切れば、その数を最後の一覧にだけ付け、減れば外して要約値を変える", async () => {
    const rows = Array.from({ length: 103 }, (_, i) => rowOf(i + 1, { repo_name: `acme/r${i}`, url: `https://github.com/acme/r${i}/issues/1` }));
    const cut = await listsOf(rows);
    expect(cut).toHaveLength(100);
    expect(cut.flatMap(({ repositories_rest }) => repositories_rest ?? [])).toEqual([3]);
    expect(cut.at(-1)?.repositories_rest).toBe(3);
    const whole = await listsOf(rows.slice(0, 100));
    expect(whole.at(-1)).not.toHaveProperty("repositories_rest");
    expect(whole.at(-1)?.digest).not.toBe(cut.at(-1)?.digest);
    expect(whole[0]?.digest).toBe(cut[0]?.digest);
  });

  it("切っていなければ、残りの数の項目を付けない", async () => {
    expect(JSON.stringify(await listsOf(rowsOf(2)))).not.toContain("_rest");
  });
});
