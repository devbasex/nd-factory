import { idOf } from "./ids.ts";
import {
  type ApprovalGate,
  type ApprovalMaterial,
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

// ---- 要求の承認のモック（#1698・#2560） ----

const MOCK_REF = /^([^/]+)\/([^/]+)$/;

/** モックの ref（`<プロジェクトの ID>/<共有文書の ID>`）が指す共有文書。読めなければ null */
export function mockTargetOf(ref: string): { readonly project_id: string; readonly doc: string } | null {
  const [, project_id = "", doc = ""] = MOCK_REF.exec(ref) ?? [];
  return idOf("prj").safeParse(project_id).success && idOf("doc").safeParse(doc).success ? { project_id, doc } : null;
}

/** 差分が足したか変えたモック（`mock/` か `mocks/` の下の HTML）のパス。消したものは含めない */
export const mockPathsOf = (diff: string): string[] => [...diff.matchAll(/^\+\+\+ b\/((?:[^\t\n]*\/)?mocks?\/[^\t\n]*\.html?)\t?$/gm)].flatMap(([, path]) => path ?? []);

/** 要求の承認の取り次ぎの資料に、モックの扱い（読む資料の先頭のモックか、モックが無い理由の no_mock）が書かれていなければ、直し方の文。合うか、ほかの区分なら null */
export function mockProblem(gate: ApprovalGate, relay: { readonly evidence: readonly { readonly kind: string }[]; readonly no_mock?: string | undefined }): string | null {
  if (gate !== "requirement" || relay.evidence[0]?.kind === "mock" || relay.no_mock !== undefined) return null;
  return "要求の承認に、モックを開くリンクがありません。モックがあれば nd-doc publish で共有文書に出し、その URL を evidence の先頭に kind を mock、ref を URL にして書いてください。無ければ no_mock に、無い理由（見た目を変えない要求なら、そのこと）を書いてください";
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

type TargetOf<K extends DocumentTarget["kind"]> = Extract<DocumentTarget, { readonly kind: K }> | null;

function issueTargetOf(text: string): TargetOf<"issue"> {
  const [, repo, number, section] = ISSUE_REF.exec(text) ?? [];
  return number === undefined || Number(number) < 1 ? null : { kind: "issue", repo: repo ?? null, number: Number(number), section: section?.trim() || null };
}

function commitTargetOf(text: string): TargetOf<"commit"> {
  const [, repo, sha] = COMMIT_REF.exec(text) ?? [];
  return sha === undefined ? null : { kind: "commit", repo: repo ?? null, sha };
}

function fileTargetOf(text: string): TargetOf<"file"> {
  // `src/a.ts:10` の `src/a.ts` は owner/name の形にも合うので、コロンの後ろが行の番号だけならリポジトリと読まない
  const prefixed = REPO_PREFIX.exec(text);
  const [repo, rest] = prefixed !== null && !/^\d+(?:-\d+)?$/.test(prefixed[2] ?? "") ? [prefixed[1] ?? null, prefixed[2] ?? ""] : [null, text];
  const [, path, line, end] = PATH_LINES.exec(rest) ?? [];
  if (path === undefined || !isPlainPath(path)) return null;
  return { kind: "file", repo, path, line: line === undefined ? null : Number(line), end: end === undefined ? null : Number(end) };
}

/**
 * 読む資料の ref を、指す先にする。書ける形は Issue と PR が `owner/name#番号[:節の見出し]` か `#番号[:節の見出し]`、コミットが `owner/name@<SHA>` か `<SHA>`、
 * ファイルが `owner/name:<パス>[:行[-行]]` か `<パス>[:行[-行]]`。読めなければ null
 */
export function documentTargetOf(kind: string, ref: string): DocumentTarget | null {
  const text = ref.trim();
  if (kind === "issue") return issueTargetOf(text);
  if (kind === "commit") return commitTargetOf(text);
  return kind === "file" ? fileTargetOf(text) : null;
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

// ---- 書き直しに抜けている項目（#3880） ----

/** 取り次ぎの資料に必ず要る文と、その名前。依頼の前置きと同じ項目 */
export const RELAY_HEAD_NAMES = { premise: "前提", problem: "課題", to_decide: "決めたいこと" } as const;
const RELAY_HEAD_KEYS = ["premise", "problem", "to_decide"] as const satisfies readonly (keyof typeof RELAY_HEAD_NAMES)[];

type CitedEvidence = Pick<RelayMaterial["evidence"][number], "url" | "ref"> & { readonly kind: string };

const GITHUB_REPO_URL = new RegExp(`^https://github\\.com/(${REPO})/`);
/** owner/name を省いた ref の前に、リポジトリの名前を付けるときの区切り */
const REPO_SEPARATORS: Readonly<Record<DocumentTarget["kind"], string>> = { issue: "", commit: "@", file: ":" };

/** ファイルの ref の終わりの `#節の見出し`。拡張子の後ろだけを見出しと読む（`notes#1.md` は名前） */
const FILE_HEADING = /(\.[A-Za-z0-9]+)#[^/]*$/;

/** 資料が指すもの。repo は owner/name、target のファイルのパスは節の見出しを除いたもの */
export type CitedDocument = { readonly key: string; readonly name: string; readonly repo: string; readonly target: DocumentTarget };

/**
 * 資料が指すもの。key は同じ資料かを比べる値で、行と節の違いは見ない。name は書き直しの ref にそのまま書ける、リポジトリを付けた名前。
 * repository は、owner/name を省いた ref が指すリポジトリ。書き直しの資料として指せない種類（コマンドの出力・リンク）と、読めない ref は null
 */
export function citedOf({ kind, ref, url }: CitedEvidence, repository: string): CitedDocument | null {
  const text = kind === "file" ? ref.trim().replace(FILE_HEADING, "$1") : ref.trim();
  const target = documentTargetOf(kind, text);
  if (target === null) return null;
  const repo = target.repo ?? GITHUB_REPO_URL.exec(url ?? "")?.[1] ?? repository;
  const place = target.kind === "issue" ? String(target.number) : target.kind === "commit" ? target.sha : target.path;
  const prefix = target.repo === null ? `${repo}${REPO_SEPARATORS[target.kind]}` : "";
  return { key: `${target.kind} ${repo.toLowerCase()} ${place}`, name: `${prefix}${text}`, repo, target };
}

const isBlank = (text: string | undefined): boolean => text === undefined || text.trim() === "";

type AskedEvidence = NonNullable<ApprovalMaterial["ask"]>["evidence"][number];

/** 元の依頼（material）の資料のうち、書き直しの資料（evidence）に残っていないもの。同じものを指す資料は 1 件にする */
export function missingDocuments(evidence: readonly CitedEvidence[], material: Pick<ApprovalMaterial, "ask"> | null, repository: string): (CitedDocument & { readonly evidence: AskedEvidence })[] {
  const kept = new Set(evidence.map((e) => citedOf(e, repository)?.key));
  const documents = new Map<string, CitedDocument & { readonly evidence: AskedEvidence }>();
  for (const e of material?.ask?.evidence ?? []) {
    const cited = citedOf(e, repository);
    if (cited !== null && !kept.has(cited.key)) documents.set(cited.key, { ...cited, evidence: e });
  }
  return [...documents.values()];
}

/**
 * 取り次ぎの資料（書き直し）に抜けている項目の名前のすべて。前提・課題・決めたいことはいつも要り、承認の対象と資料は、元の依頼（material）にあったものだけが要る。
 * repository は元の依頼のリポジトリ。API が断るのと、nd ランタイムが名前を添えるのに、同じものを使う。
 * 既定のブランチに無いファイルと、登録していないリポジトリのファイル（#3912）、確かめられないコミット（#3919）は、`nd-approvals escalate` が送る前に、指せないことを添えた資料として足す（nd ランタイムの relay-absent-files.ts）ので、ここでは抜けにならない（#3905）
 */
export function relayMissing(
  relay: Pick<RelayMaterial, keyof typeof RELAY_HEAD_NAMES | "target"> & { readonly evidence: readonly CitedEvidence[] },
  material: Pick<ApprovalMaterial, "ask" | "brief"> | null,
  repository: string,
): string[] {
  const texts = RELAY_HEAD_KEYS.filter((key) => isBlank(relay[key])).map((key) => `${RELAY_HEAD_NAMES[key]}（${key}）`);
  const target = material?.brief?.target !== undefined && isBlank(relay.target?.title) ? ["承認の対象（target）"] : [];
  const documents = missingDocuments(relay.evidence, material, repository).map(({ name, evidence }) => `資料「${name}」（evidence の ${evidence.kind}）`);
  return [...texts, ...target, ...documents];
}

// ---- 捌く者へ頼む文に載せる書き方の決まり ----

/** 捌く者へ頼む文（triage.ts の triageAskText）に載せる、人へ出す資料の書き方の決まり */
export const RELAY_WRITING_RULES: readonly string[] = [
  "人へ出す資料の書き方:",
  `- decide に決めることを 1 文で、recommendation.reason に推す理由を ${String(RELAY_REASON_SENTENCES)} 文までで、points に要点を ${String(RELAY_POINTS_MAX)} つまで（1 つ 1 文）書く`,
  "- premise に前提（何の話か）、problem に課題（今、何に困っているか）、to_decide に決めたいことを必ず書く",
  "- headline に、何を決めるかの 1 文の要約を「〜するか」の形で書く（日本語は 15 文字、英語は 26 文字まで。大事な語を先に置く）。通知の題になる。省くと、元の依頼の要約か題が出る。Issue の番号だけで指さず、依頼の題に無い中身は書かない",
  "- 元の依頼にあった承認の対象と資料を残す。承認の対象は target に title（あれば version と url）で、資料（ファイル・Issue・PR・コミット）は evidence に書く。抜けると断られ、抜けた項目の名前が返る",
  "- 元の依頼のファイルが既定のブランチに無ければ、そのファイルを持つ PR を evidence で指す。開いている PR のどれにも無ければ、evidence に書かなくてよい。指せなかったことは、仕組みが資料に書き足す",
  "- 元の依頼のファイルかコミットが、プロジェクトに登録していないリポジトリのものなら、evidence に書かない。見つからないコミットも書かない。確かめられなかった資料として、仕組みがリポジトリと、パスか SHA を書き足す",
  "- 選択肢の description には、選ぶと利用者に何が起きるかを書く",
  "- 仕組みの内側の言葉（コマンド・ファイルの名前・内部の状態の名前）は使わないか、利用者の言葉に言い換える。初めて出る語は短く説明する",
  "- 同じことを 2 度書かない。Markdown の記号（` や ** など）は使わない",
  "- evidence には読む順に、kind（file・issue・commit）・ref（owner/name#番号・owner/name:パス・owner/name@SHA）・title・note（何が書いてあるかを 1 行。points と同じ文は書かない）を書く。URL と抜粋は書かない",
  "- 要求の承認では、モックを nd-doc publish で共有文書に出し、evidence の先頭に kind を mock、ref を共有文書の URL にして必ず置く。モックが無ければ、no_mock に無い理由（見た目を変えないなら、そのこと）を 1 行で書く",
  "- 資料の中身（変わるファイル・CI の結果・抜粋）は、仕組みが実物から取ってフロントに出す。Issue は owner/name#番号:節の見出し（例 #12:受け入れ条件）で読ませる節を、ファイルは :行-行 で読ませる行を指す",
];
