import { z } from "zod";
import { idOf } from "./ids.ts";
import { sha256Hex, uuid } from "./rows/common.ts";
import { localRole } from "./rows/local/conversations.ts";
import { commitSha, gitBranch, githubRepo, repoPath, utcDateTime } from "./values.ts";

// 再開用のコピーの中身の形（docs/nd-factory/session-move.md の「コピーの中身の形」）。まとめる元の PC と、戻す移す先の PC が同じ形を使う。
// 最初の分と後の分は、それぞれ 1 つの tar を zstd で圧縮し、age で暗号化したもの。tar の先頭は一覧の JSON で、後ろにファイルの中身が一覧の files の順に並ぶ。
// 一覧も暗号文の中にだけ置き、API へ送らない

export const CARRY_PARTS = ["first", "rest"] as const;
export type CarryPart = (typeof CARRY_PARTS)[number];

const MB = 1024 * 1024;
// 圧縮した後（暗号化の前）の大きさの上限（バイト）と、2 つの分を合わせたファイルの数の上限
export const CARRY_LIMITS = { fileBytes: 50 * MB, partBytes: { first: 100 * MB, rest: 300 * MB }, files: 30_000 } as const;

// 暗号文は、圧縮した中身より宛先と区切りごとの印の分だけ大きい。その分を上限に足す
const CARRY_SEAL_BYTES = 1_000_000;
/** 分ごとの、暗号文の大きさの上限（バイト） */
export const CARRY_SEALED_BYTES_MAX: Readonly<Record<CarryPart, number>> = { first: CARRY_LIMITS.partBytes.first + CARRY_SEAL_BYTES, rest: CARRY_LIMITS.partBytes.rest + CARRY_SEAL_BYTES };

// コピーを作れないか戻せない理由。invalid は、受け取ったコピーが壊れているか、決まりに合わない
export const CARRY_REFUSALS = ["git", "records", "too_large", "invalid", "failed"] as const;

// tar の中の名前。ファイルの中身は一覧の中の番号（0 から）で置き、パスを tar に書かない。展開する側は、一覧を確かめるまでどこにも置かない
export const CARRY_MANIFEST_ENTRY = "manifest.json";
export const carryFileEntry = (index: number): string => `files/${index}`;

// git bundle に入れるコミットの ref。移す先の ref とぶつからないよう専用の場所に置き、戻した後に消す
export const carryRef = (commit: string): string => `refs/nd-carry/${commit}`;

// ファイルの種類と、それを入れる分。conversation は続ける会話の会話ログ、git_bundle は Git の変更の束、ndf は .ndf/、run_record は耐久ワークフローの記録、
// state は NDF と nd ランタイムの状態、transcript はほかの会話ログと会話に添えた画像、outside はリポジトリの外に AI が置いたファイル
export const CARRY_KINDS = { conversation: "first", git_bundle: "first", ndf: "first", run_record: "first", state: "first", transcript: "rest", outside: "rest" } as const satisfies Readonly<Record<string, CarryPart>>;
export type CarryKind = keyof typeof CARRY_KINDS;

const WORK_SEGMENT = "work";

/** `/work` からのパスに置くシンボリックリンクの先が、`/work` の中に留まるか */
export function staysInWork(path: string, target: string): boolean {
  if (target === "" || target.includes("\0")) return false;
  // 絶対パスは根から、相対パスはリンクのあるフォルダからたどる
  const at = target.startsWith("/") ? [] : [WORK_SEGMENT, ...path.split("/").slice(0, -1)];
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") at.pop();
    else at.push(segment);
    // 途中で一度でも外へ出たら断る。根から始める絶対パスも、最初の段が work でなければ外
    if (at[0] !== WORK_SEGMENT) return false;
  }
  return at[0] === WORK_SEGMENT;
}

// どのパスも `/work` からの相対パス。絶対パスと「..」を含まない
const carryFile = z.strictObject({
  kind: z.enum(Object.keys(CARRY_KINDS) as [CarryKind, ...CarryKind[]]),
  path: repoPath,
  // 圧縮する前の大きさと要約値。戻す側は、どちらも合うものだけを置く
  bytes: z.int().min(0),
  sha256: sha256Hex,
  executable: z.boolean(),
});
export type CarryFile = z.infer<typeof carryFile>;

const carryLink = z.strictObject({ path: repoPath, target: z.string().min(1).max(4_096) }).refine(({ path, target }) => staysInWork(path, target), { message: "シンボリックリンクが /work の外を指す" });

// worktree 1 つ（メインディレクトリを含む）。index はステージした中身、work は作業中の中身（追跡していないファイルを含む）をコミットの形にしたもので、変更が無ければ head と同じ
const carryWorktree = z.strictObject({
  path: repoPath,
  // ブランチを出していなければ null
  branch: gitBranch.nullable(),
  head: commitSha,
  index: commitSha,
  work: commitSha,
  // 衝突を直している途中か rebase などの途中だった。途中の操作は引き継がず、work の中身だけを戻す
  interrupted: z.boolean(),
});

const carryRepository = z.strictObject({
  // メインディレクトリ
  directory: repoPath,
  repository: githubRepo,
  // 束の土台。GitHub の既定のブランチの先頭
  base: commitSha,
  // 束のファイルの path。移す先は、ここに置いてから取り込み、取り込んだら消す。運ぶコミットが無ければ null
  bundle: repoPath.nullable(),
  worktrees: z.array(carryWorktree).min(1),
  // push していないコミットのあるブランチ
  branches: z.array(z.strictObject({ name: gitBranch, commit: commitSha })),
  // 新しい順
  stashes: z.array(z.strictObject({ commit: commitSha, message: z.string() })),
});

// 引き継がないものと、その理由。file_limit・part_limit・count_limit は上限を超えた、ignored は .gitignore に当たる（.env など）、unsupported は上の形で運べない名前かリンク
export const carryOmittedReason = z.enum(["file_limit", "part_limit", "count_limit", "ignored", "unsupported"]);
export const carryOmitted = z.strictObject({
  // 運べない名前も知らせるので、path の形に縛らない
  path: z.string().min(1).max(4_096),
  // 圧縮する前の大きさ
  bytes: z.int().min(0),
  reason: carryOmittedReason,
});
export type CarryOmitted = z.infer<typeof carryOmitted>;

// コピー 1 つの事実。元の PC と、コピーを作ったときの世代。コピーの行と同じ値で、取り違えと、最初の分と後の分の食い違いを見分ける
export const carryFacts = z.strictObject({ session_id: idOf("ses"), machine_id: idOf("mch"), generation: z.int().min(1), created_at: utcDateTime });
export type CarryFacts = z.infer<typeof carryFacts>;

// 作業場所へ戻した結果
export const carryRestored = z.strictObject({
  // 途中だった `ndf run`。continue は記録を読み戻したので続く、restart は読み戻せず始め直しが要る、none は記録を運んでいない
  runs: z.enum(["continue", "restart", "none"]),
  // 衝突の解消や rebase の途中だった worktree（`/work` からのパス）。途中の操作は引き継いでいない
  interrupted: z.array(z.string()),
  // 移した先に違う中身が既にあり、置かなかったファイルとリンクの数（後の分だけ）
  kept: z.int().min(0),
  // この分で引き継がなかったもの。名前に仕事の中身が出るので、ログにも API への要求にも出さない
  omitted: z.array(carryOmitted),
});
export type CarryRestored = z.infer<typeof carryRestored>;

const common = {
  // 形の版。知らない版のコピーは戻さない
  format: z.literal(1),
  ...carryFacts.shape,
  files: z.array(carryFile).max(CARRY_LIMITS.files),
  links: z.array(carryLink).max(CARRY_LIMITS.files),
  // この分で引き継がないもの
  omitted: z.array(carryOmitted),
};

/** 分ごとの一覧の JSON */
export const carryManifest = z
  .discriminatedUnion("part", [
    z.strictObject({
      part: z.literal("first"),
      ...common,
      // `claude --resume` で続ける会話
      conversations: z.array(z.strictObject({ role: localRole.extract(["organizer", "butler"]), conversation_id: uuid })),
      repositories: z.array(carryRepository),
    }),
    z.strictObject({ part: z.literal("rest"), ...common }),
  ])
  .superRefine((manifest, ctx) => {
    const paths = [...manifest.files, ...manifest.links].map(({ path }) => path);
    if (new Set(paths).size !== paths.length) ctx.addIssue({ code: "custom", message: "同じパスが 2 つある" });
    if (manifest.files.some(({ kind }) => CARRY_KINDS[kind] !== manifest.part)) ctx.addIssue({ code: "custom", path: ["files"], message: "ほかの分に入れる種類のファイルがある" });
    if (manifest.part === "rest") return;
    const bundles = new Set(manifest.files.flatMap(({ kind, path }) => (kind === "git_bundle" ? [path] : [])));
    if (manifest.repositories.some(({ bundle }) => bundle !== null && !bundles.has(bundle))) ctx.addIssue({ code: "custom", path: ["repositories"], message: "束のファイルが files に無い" });
  });
export type CarryManifest = z.infer<typeof carryManifest>;

// 引き継がなかったものの一覧を、PC の nd ランタイムからブラウザーへ中継で届ける形（session-move.md の「上限」）。エディターの中継に項目の種類 carry で載せ、
// 接続を開いたセッションの一覧だけを答える。まだ受け取っていない分は入らない。left_bytes は、移動済みのセッションの元の PC だけが付ける、その PC に残る分の大きさ（バイト）。まだ測っていなければ付けない
export const carryListRequest = z.strictObject({ op: z.literal("omitted") });
export type CarryListRequest = z.infer<typeof carryListRequest>;
export const carryListReply = z.discriminatedUnion("ok", [z.strictObject({ ok: z.literal(true), omitted: z.array(carryOmitted), left_bytes: z.int().min(0).optional() }), z.strictObject({ ok: z.literal(false), error: z.enum(["not_found", "failed"]) })]);
export type CarryListReply = z.infer<typeof carryListReply>;
