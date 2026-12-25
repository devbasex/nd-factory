import { idOf } from "./ids.ts";
import {
  type ApprovalGate,
  RELAY_DECIDE_MAX,
  RELAY_DESCRIPTION_MAX,
  RELAY_DOCUMENT_KINDS,
  RELAY_POINT_MAX,
  RELAY_POINTS_MAX,
  RELAY_REASON_MAX,
  RELAY_REASON_SENTENCES,
  type RelayMaterial,
} from "./rows/decisions.ts";

// 取り次ぎの資料の書き方の決まり（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1488）。
// 人が上から読むだけで判断できるよう、決めることは 1 文・推す理由は 2 文まで・要点は 5 つまでで 1 つ 1 文にし、読む資料は GitHub で開けるものと、共有文書に出したモックだけを指す。
// `nd-approvals escalate` が、送る前にこの決まりで確かめ、直す所を 1 行ずつ返す

/** 文の数。句点（。．！？!?）と、後ろに空白か終わりの続く . で区切り、中身の無い区切りは数えない */
export function sentenceCount(text: string): number {
  return text
    .split(/[。．！？!?]|\.(?=\s|$)/u)
    .map((part) => part.trim())
    .filter((part) => part !== "").length;
}

const chars = (text: string): number => [...text].length;

/** 取り次ぎの資料のうち、書き方の決まりで確かめる欄。読む資料は種類と説明だけを見る（指す先は documentTargetOf で確かめる） */
export type RelayDraft = Pick<RelayMaterial, "options" | "recommendation" | "no_mock"> & {
  readonly decide: string;
  readonly points: readonly string[];
  readonly evidence: readonly { readonly kind: string; readonly note: string }[];
};

/** 同じ文かを比べる形。空白と句読点の違いを除く */
const sameText = (text: string): string => text.normalize("NFKC").replace(/[\s\p{P}]/gu, "");

/** 書き方の決まりに合わない所を、場所と直し方の 1 行ずつにする。合えば空 */
export function relayProblems(relay: RelayDraft): string[] {
  const problems: string[] = [];
  const oneSentence = (where: string, text: string, max: number): void => {
    if (chars(text) > max) problems.push(`${where}: ${String(max)} 文字までにしてください（今は ${String(chars(text))} 文字）`);
    if (sentenceCount(text) > 1) problems.push(`${where}: 1 文にしてください（今は ${String(sentenceCount(text))} 文）`);
  };
  oneSentence("decide", relay.decide, RELAY_DECIDE_MAX);
  const reason = relay.recommendation.reason;
  if (chars(reason) > RELAY_REASON_MAX) problems.push(`recommendation.reason: ${String(RELAY_REASON_MAX)} 文字までにしてください（今は ${String(chars(reason))} 文字）`);
  if (sentenceCount(reason) > RELAY_REASON_SENTENCES) problems.push(`recommendation.reason: ${String(RELAY_REASON_SENTENCES)} 文までにしてください（今は ${String(sentenceCount(reason))} 文）`);
  if (relay.points.length === 0 || relay.points.length > RELAY_POINTS_MAX) problems.push(`points: 1〜${String(RELAY_POINTS_MAX)} 個にしてください（今は ${String(relay.points.length)} 個）`);
  relay.points.forEach((point, i) => oneSentence(`points[${String(i)}]`, point, RELAY_POINT_MAX));
  relay.options.forEach((option, i) => {
    if (chars(option.description) > RELAY_DESCRIPTION_MAX) problems.push(`options[${String(i)}].description: ${String(RELAY_DESCRIPTION_MAX)} 文字までにしてください（今は ${String(chars(option.description))} 文字）`);
  });
  relay.evidence.forEach((e, i) => {
    if (!(RELAY_DOCUMENT_KINDS as readonly string[]).includes(e.kind)) {
      problems.push(`evidence[${String(i)}].kind: ${e.kind} はリンクにできません。${RELAY_DOCUMENT_KINDS.join("・")} のどれかを指すか、分かったことを points に書いてください`);
    }
    const same = relay.points.findIndex((point) => sameText(point) === sameText(e.note));
    if (same >= 0) problems.push(`evidence[${String(i)}].note: points[${String(same)}] と同じ文です。この資料のどこに何が書いてあるかを書いてください`);
  });
  relay.evidence.forEach((e, i) => {
    if (e.kind === "mock" && relay.evidence[i - 1] !== undefined && relay.evidence[i - 1]?.kind !== "mock") problems.push(`evidence[${String(i)}]: モックは、ほかの資料より先に置いてください`);
  });
  if (relay.no_mock !== undefined && relay.evidence.some((e) => e.kind === "mock")) problems.push("no_mock: evidence にモックがあるので、外してください");
  return problems;
}

// ---- 要求の承認と設計の承認のモック（#1698・#2560） ----

const MOCK_REF = /^([^/]+)\/([^/]+)$/;

/** モックの ref（`<プロジェクトの ID>/<共有文書の ID>`）が指す共有文書。読めなければ null */
export function mockTargetOf(ref: string): { readonly project_id: string; readonly doc: string } | null {
  const [, project_id = "", doc = ""] = MOCK_REF.exec(ref) ?? [];
  return idOf("prj").safeParse(project_id).success && idOf("doc").safeParse(doc).success ? { project_id, doc } : null;
}

/** 差分が足したか変えたモック（`mock/` か `mocks/` の下の HTML）のパス。消したものは含めない */
export const mockPathsOf = (diff: string): string[] => [...diff.matchAll(/^\+\+\+ b\/((?:[^\t\n]*\/)?mocks?\/[^\t\n]*\.html?)\t?$/gm)].flatMap(([, path]) => path ?? []);

/** モックの扱いを書かせる承認の区分と、直し方の文での呼び方 */
const MOCK_GATES: Partial<Record<ApprovalGate, { readonly approval: string; readonly subject: string }>> = {
  requirement: { approval: "要求の承認", subject: "要求" },
  design: { approval: "設計の承認", subject: "設計" },
};

/**
 * 要求の承認か設計の承認の取り次ぎの資料に、モックの扱いが書かれていなければ、直し方の文。合うか、ほかの区分なら null。
 * 読む資料の先頭にモックを置くか、モックが無い理由（no_mock）を書く。設計の差分（diff。分からなければ null）がモックを変えていれば、無いとは書けない。
 * 要求の承認は作る前で設計の差分を持たないので、差分とは照らさない
 */
export function mockProblem(gate: ApprovalGate, relay: { readonly evidence: readonly { readonly kind: string }[]; readonly no_mock?: string | undefined }, diff: string | null): string | null {
  const names = MOCK_GATES[gate];
  if (names === undefined || relay.evidence[0]?.kind === "mock") return null;
  const [path] = gate === "design" ? mockPathsOf(diff ?? "") : [];
  const how = "nd-doc publish で共有文書に出し、その URL を evidence の先頭に kind を mock、ref を URL にして書いてください";
  if (path !== undefined) return `${names.approval}に、モック（${path}）を開くリンクがありません。${how}`;
  return relay.no_mock === undefined ? `${names.approval}に、モックを開くリンクがありません。モックがあれば ${how}。無ければ no_mock に、無い理由（見た目を変えない${names.subject}なら、そのこと）を書いてください` : null;
}

// ---- 読む資料の指す先 ----

// GitHub の owner/name（values.ts の githubRepo と同じ形）
const REPO = "[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}";
const ISSUE_REF = new RegExp(`^(?:(${REPO}))?#(\\d{1,9})(?::(.+))?$`);
const COMMIT_REF = new RegExp(`^(?:(${REPO})@)?([0-9a-f]{7,40})$`);
const REPO_PREFIX = new RegExp(`^(${REPO}):(.+)$`);
const PATH_LINES = /^([^:]+?)(?::(\d{1,7})(?:-(\d{1,7}))?)?$/;

/** 読む資料が指す先。Issue の section は、指した節の見出し（無ければ null）。repo は書いていなければ null（セッションのメインリポジトリを指す） */
export type DocumentTarget =
  | { readonly kind: "issue"; readonly repo: string | null; readonly number: number; readonly section: string | null }
  | { readonly kind: "commit"; readonly repo: string | null; readonly sha: string }
  | { readonly kind: "file"; readonly repo: string | null; readonly path: string; readonly line: number | null; readonly end: number | null };

/** ファイルのパスとして読めるか。根からのパス・`.` と `..` の区切り・空の区切りは読まない */
const isPlainPath = (path: string): boolean => path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * 読む資料の ref を、指す先にする。書ける形は Issue と PR が `owner/name#番号[:節の見出し]` か `#番号[:節の見出し]`、コミットが `owner/name@<SHA>` か `<SHA>`、
 * ファイルが `owner/name:<パス>[:行[-行]]` か `<パス>[:行[-行]]`。読めなければ null
 */
export function documentTargetOf(kind: string, ref: string): DocumentTarget | null {
  const text = ref.trim();
  if (kind === "issue") {
    const [, repo, number, section] = ISSUE_REF.exec(text) ?? [];
    return number === undefined || Number(number) < 1 ? null : { kind, repo: repo ?? null, number: Number(number), section: section?.trim() || null };
  }
  if (kind === "commit") {
    const [, repo, sha] = COMMIT_REF.exec(text) ?? [];
    return sha === undefined ? null : { kind, repo: repo ?? null, sha };
  }
  if (kind !== "file") return null;
  // `src/a.ts:10` の `src/a.ts` は owner/name の形にも合うので、コロンの後ろが行の番号だけならリポジトリと読まない
  const prefixed = REPO_PREFIX.exec(text);
  const [repo, rest] = prefixed !== null && !/^\d+(?:-\d+)?$/.test(prefixed[2] ?? "") ? [prefixed[1] ?? null, prefixed[2] ?? ""] : [null, text];
  const [, path, line, end] = PATH_LINES.exec(rest) ?? [];
  if (path === undefined || !isPlainPath(path)) return null;
  return { kind, repo, path, line: line === undefined ? null : Number(line), end: end === undefined ? null : Number(end) };
}

/** URL の 1 区切り。承認資料に載せてよい URL の文字（apps/api の urls.ts）に収まるよう、`!'()*` も符号にする */
const encodeSegment = (part: string): string => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** 指す先の GitHub の URL。ファイルとコミットは、確かめたコミットの 40 桁の SHA（sha）で指す */
export function documentUrl(target: DocumentTarget, repo: string, sha: string | null = null): string {
  const base = `https://github.com/${repo}`;
  if (target.kind === "issue") return `${base}/issues/${String(target.number)}`;
  if (target.kind === "commit") return `${base}/commit/${sha ?? target.sha}`;
  const lines = target.line === null ? "" : `#L${String(target.line)}${target.end === null ? "" : `-L${String(target.end)}`}`;
  return `${base}/blob/${sha ?? "HEAD"}/${target.path.split("/").map(encodeSegment).join("/")}${lines}`;
}

// ---- 捌く者へ頼む文に載せる書き方の決まり ----

/** 捌く者へ頼む文（triage.ts の triageAskText）に載せる、人へ出す資料の書き方の決まり */
export const RELAY_WRITING_RULES: readonly string[] = [
  "人へ出す資料の書き方:",
  `- decide に決めることを 1 文で、recommendation.reason に推す理由を ${String(RELAY_REASON_SENTENCES)} 文までで、points に要点を ${String(RELAY_POINTS_MAX)} つまで（1 つ 1 文）書く`,
  "- 選択肢の description には、選ぶと利用者に何が起きるかを書く",
  "- 仕組みの内側の言葉（コマンド・ファイルの名前・内部の状態の名前）は使わないか、利用者の言葉に言い換える。初めて出る語は短く説明する",
  "- 同じことを 2 度書かない。Markdown の記号（` や ** など）は使わない",
  "- evidence には読む順に、kind（file・issue・commit）・ref（owner/name#番号・owner/name:パス・owner/name@SHA）・title・note（何が書いてあるかを 1 行。points と同じ文は書かない）を書く。URL と抜粋は書かない",
  "- 要求の承認と設計の承認では、モックを nd-doc publish で共有文書に出し、evidence の先頭に kind を mock、ref を共有文書の URL にして必ず置く。モックが無ければ、no_mock に無い理由（見た目を変えないなら、そのこと）を 1 行で書く",
  "- 資料の中身（変わるファイル・CI の結果・抜粋）は、仕組みが実物から取ってフロントに出す。Issue は owner/name#番号:節の見出し（例 #12:受け入れ条件）で読ませる節を、ファイルは :行-行 で読ませる行を指す",
];
