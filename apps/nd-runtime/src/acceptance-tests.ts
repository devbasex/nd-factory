import { createHash } from "node:crypto";
import { ACCEPTANCE_BATCH_MAX, type AcceptanceSummaries, type AcceptanceTestsCreateRequest } from "@nd-factory/contracts/machine-endpoint";
import { ACCEPTANCE_REPOSITORIES_MAX, ACCEPTANCE_TESTS_MAX, type AcceptanceTest, acceptanceTest } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { type AcceptanceList, acceptanceList } from "@nd-factory/contracts/runtime-channel/queues";
import { githubRepo } from "@nd-factory/contracts/values";
import { z } from "zod";
import { canonical, cut } from "./approvals.ts";
import { OUTPUT_BROKEN } from "./ndf-runs.ts";
import { cloneOf, type SessionPlace } from "./session-approvals.ts";
import { readAsks } from "./session-asks.ts";
import { limited, safeText } from "./session-queue-items.ts";

// 受け入れテストの行（`ndf supervisor --status` の `metrics.acceptance_tests`）を、リポジトリごとの一覧にして送る形にする
// （docs/nd-factory/detail/acceptance-tests.md の「nd ランタイムの読み取り」）。文は伏せてから切る

/** 1 つの欄の上限（検証依頼の手順と同じ）と、題・説明などの短い欄の上限 */
const FIELD_MAX = 2_000;
const TITLE_MAX = 256;
const NOTE_MAX = 500;

// NDF の行える場所・OS・待っているものの語（human_rows.schema.json と supervisor.result.schema.json）と、送る語
const PLACES = {
  スマートフォン: "phone",
  "PC のブラウザー": "pc_browser",
  "特定の OS の実機": "os_device",
  権限の要る設定: "permission",
  場面が来たとき: "occasion",
} as const satisfies Record<string, AcceptanceTest["environment"]["place"]>;
const DEVICE_OS = { macOS: "macos", Windows: "windows", Linux: "linux", iPhone: "ios", iPad: "ios", Android: "android" } as const satisfies Record<string, AcceptanceTest["environment"]["os"]>;
const WAITING = { release: "release", arrival: "delivery", ai_check: "ai_check" } as const satisfies Record<string, NonNullable<AcceptanceTest["waiting"]>["for"]>;
const keysOf = <T extends object>(map: T) => Object.keys(map) as [keyof T & string, ...(keyof T & string)[]];

const row = z.looseObject({
  id: z.string(),
  // まだ読めていなければ null で、そのときの行の ID は仮のもの
  repo: z.string(),
  repo_name: githubRepo.nullable(),
  issue: z.int(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  text: z.string(),
  // 知らない語は、書かれていないものとして扱う
  place: z.enum(keysOf(PLACES)).nullable().catch(null),
  os: z.enum(keysOf(DEVICE_OS)).nullish().catch(null),
  detail: z.string().nullable(),
  steps: z.looseObject({ open_at: z.string(), do: z.string(), good: z.string() }).nullable(),
  procedure: z.looseObject({ path: z.string(), heading: z.string().nullish() }).nullish(),
  wait: z.looseObject({ waiting_for: z.enum(keysOf(WAITING)), note: z.string().nullish() }).nullable(),
});
type Row = z.infer<typeof row>;

/** 残しておく一覧のファイルの形（セッションの ID ごと） */
export const savedAcceptanceLists = z.record(z.string(), z.array(acceptanceList));

const shortText = (text: string | null | undefined): string | null => (text == null || text === "" ? null : safeText(text, NOTE_MAX));

/** 送る 1 件。形が合わなければ null */
function testOf({ id, issue, url, title, text, place, os, detail, steps, procedure, wait }: Row): AcceptanceTest | null {
  const truncated: AcceptanceTest["truncated"] = [];
  const field = (name: AcceptanceTest["truncated"][number], value: string): string => {
    const safe = safeText(value, Number.MAX_SAFE_INTEGER);
    if (safe.length > FIELD_MAX) truncated.push(name);
    return cut(safe, FIELD_MAX);
  };
  const test = acceptanceTest.safeParse({
    test_id: id,
    issue,
    title: safeText(title ?? "", TITLE_MAX),
    url,
    check: field("check", text),
    environment: { place: place === null ? "unspecified" : PLACES[place], os: os == null ? null : DEVICE_OS[os], note: shortText(detail) },
    steps: steps === null ? null : { open: field("open", steps.open_at), do: field("do", steps.do), expect: field("expect", steps.good) },
    document: procedure == null ? null : { path: procedure.path, heading: procedure.heading == null ? null : safeText(procedure.heading, TITLE_MAX) },
    waiting: wait === null ? null : { for: WAITING[wait.waiting_for], note: shortText(wait.note) },
    truncated,
  });
  return test.success ? test.data : null;
}

/** 行から一覧を作る。待っているものがある行は後ろに並べ、上限で切る */
function listOf(github: string, all: readonly AcceptanceTest[], readAt: string): AcceptanceList[] {
  const ready = all.filter(({ waiting }) => waiting === null);
  const waiting = all.length - ready.length;
  const { kept: tests } = limited([...ready, ...all.filter((test) => test.waiting !== null)], ACCEPTANCE_TESTS_MAX);
  const waitingRest = waiting - tests.filter((test) => test.waiting !== null).length;
  const [first] = tests;
  if (first === undefined) return [];
  // 全部を読む先は、行の Issue の URL から番号を除いた、管理先の Issue の一覧
  return [withDigest({ github, read_at: readAt, total: ready.length, url: first.url.replace(/\/\d+$/, ""), ...(waitingRest === 0 ? {} : { waiting_rest: waitingRest }), tests })];
}

/** 一覧に要約値を付ける。サーバーは、要約値が変わった一覧だけを送ってほしいと返す */
function withDigest(list: Omit<AcceptanceList, "digest">): AcceptanceList {
  const { github: _github, read_at: _readAt, ...content } = list;
  return { ...list, digest: createHash("sha256").update(canonical(content)).digest("hex") };
}

/** リポジトリの上限まで切り、切ったリポジトリの数を最後の一覧に付ける。前の回に付けた数は外す */
function withinLimit(all: readonly AcceptanceList[]): AcceptanceList[] {
  const { kept, rest } = limited(all, ACCEPTANCE_REPOSITORIES_MAX);
  return kept.map((list, index) => {
    const { digest: _digest, repositories_rest: before, ...content } = list;
    const now = index === kept.length - 1 && rest > 0 ? rest : undefined;
    return before === now ? list : withDigest({ ...content, ...(now === undefined ? {} : { repositories_rest: now }) });
  });
}

export type ListsRead = {
  readonly rows: readonly unknown[];
  readonly readAt: string;
  /** 前に送る形にした一覧 */
  readonly previous: readonly AcceptanceList[];
  /** 作業場所の GitHub の owner/name。分からなければ null */
  readonly githubOf: (path: string) => string | null;
  /** 回答を待つ検証依頼の行の ID。読めなければ null。前の一覧にあった行が無いときだけ呼ぶ */
  readonly readAsked: () => Promise<ReadonlySet<string> | null>;
};

/**
 * NDF の行を、リポジトリごとの一覧にする。dropped は、形が合わずに送らない行の数。検証依頼を読めなければ null（前の一覧のままにする）。
 * NDF は、行の ID を付けた検証依頼が回答を待つ間、その行を外す。一覧から外すと API が始めた記録を消し、人が答えられなくなるので、前の一覧の行を残す
 */
export async function acceptanceListsOf({ rows, readAt, previous, githubOf, readAsked }: ListsRead): Promise<{ lists: AcceptanceList[]; dropped: number } | null> {
  const found = new Map<string, { github: string; tests: Map<string, AcceptanceTest> }>();
  const unnamed = new Set<string>();
  let dropped = 0;
  for (const raw of rows) {
    const read = row.safeParse(raw).data;
    if (read?.repo_name === null) {
      const github = githubOf(read.repo);
      if (github !== null) unnamed.add(github.toLowerCase());
      continue;
    }
    const test = read === undefined ? null : testOf(read);
    if (read === undefined || test === null) {
      dropped += 1;
      continue;
    }
    const key = read.repo_name.toLowerCase();
    const list = found.get(key) ?? { github: read.repo_name, tests: new Map() };
    list.tests.set(test.test_id, test);
    found.set(key, list);
  }
  // 名前を読めていないリポジトリは、前の一覧のままにする
  const unread = previous.filter(({ github }) => unnamed.has(github.toLowerCase()));
  const gone = previous.filter((list) => !unread.includes(list)).flatMap(({ github, tests }) => tests.filter(({ test_id }) => found.get(github.toLowerCase())?.tests.has(test_id) !== true).map((test) => ({ github, test })));
  const asked = gone.length === 0 ? new Set<string>() : await readAsked();
  if (asked === null) return null;
  for (const { github, test } of gone.filter((one) => asked.has(one.test.test_id))) {
    const list = found.get(github.toLowerCase()) ?? { github, tests: new Map() };
    // 上限で切られないよう先頭に置く
    found.set(github.toLowerCase(), { ...list, tests: new Map([[test.test_id, test], ...list.tests]) });
  }
  const built = [...found].filter(([key]) => !unnamed.has(key)).flatMap(([, { github, tests }]) => listOf(github, [...tests.values()], readAt));
  return { lists: withinLimit([...unread, ...built]), dropped };
}

/** 回答を待つ検証依頼の行の ID。読めなければ null */
export async function readAskedTests(place: SessionPlace, signal?: AbortSignal): Promise<ReadonlySet<string> | null> {
  const clone = await cloneOf(place, signal);
  const asks = clone === null ? null : await readAsks(place.run("ndf"), clone.path, signal);
  return asks === null || asks === OUTPUT_BROKEN ? null : new Set(asks.waiting.flatMap(({ material }) => material.verify?.acceptance_test_id ?? []));
}

/** ハートビートに載せる要約値と数 */
export const summariesOf = (lists: readonly AcceptanceList[]): AcceptanceSummaries["lists"] => lists.map(({ github, digest, total }) => ({ github, digest, total }));

/** 一覧 1 つを送る要求。行を分けて先に送り、最後の要求に見出しを添える */
export function requestsOf(session_id: AcceptanceTestsCreateRequest["session_id"], { github, tests, ...heading }: AcceptanceList): AcceptanceTestsCreateRequest[] {
  const count = Math.ceil(tests.length / ACCEPTANCE_BATCH_MAX);
  return Array.from({ length: count }, (_, i) => ({
    session_id,
    github,
    tests: tests.slice(i * ACCEPTANCE_BATCH_MAX, (i + 1) * ACCEPTANCE_BATCH_MAX),
    ...(i < count - 1 ? {} : { heading: { ...heading, test_ids: tests.map(({ test_id }) => test_id) } }),
  }));
}
