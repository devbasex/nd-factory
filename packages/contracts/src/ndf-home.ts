import { z } from "zod";

// ndf-home（利用者 1 人に 1 つの専用の private のリポジトリ）の印と名前の決まり（docs/nd-factory/mission-work.md の「専用のリポジトリ」）。
// 印は根の ndf-home.json で、種類・形の版・ランダムな ID・作った日だけを持つ。秘密・サーバーの名前・利用者の名前は書かない（I43 と同じ考え）

/** 作るときの初めの名前 */
export const NDF_HOME_NAME = "ndf-home";
/** 印のファイル（リポジトリの根） */
export const NDF_HOME_MARKER = "ndf-home.json";
/** 今の形の版。形を変えるときに上げる */
export const NDF_HOME_VERSION = 1;

/** ndf-home.json の中身。知らないキーは受けない（秘密や名前が紛れ込んだ印を、印と認めない） */
export const ndfHomeMarker = z.strictObject({
  kind: z.literal("ndf-home"),
  version: z.int().min(1),
  id: z.uuid(),
  created: z.iso.date(),
});
export type NdfHomeMarker = z.infer<typeof ndfHomeMarker>;

/**
 * 印の読み分け。none は印のファイルが無い、invalid は形の合わない印（印とみなさない）。
 * old は古い版（読めて、移す Pull Request を出す）、newer は新しすぎる版（読むだけにし、書かない）
 */
export const NDF_HOME_MARK_KINDS = ["none", "invalid", "current", "old", "newer"] as const;
export type NdfHomeMark = (typeof NDF_HOME_MARK_KINDS)[number];

/** 印のファイルの文を読み分ける。ファイルが無ければ null を渡す */
export function ndfHomeMarkOf(text: string | null): NdfHomeMark {
  if (text === null) return "none";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "invalid";
  }
  const marker = ndfHomeMarker.safeParse(parsed);
  if (!marker.success) return "invalid";
  if (marker.data.version === NDF_HOME_VERSION) return "current";
  return marker.data.version < NDF_HOME_VERSION ? "old" : "newer";
}


const NAME_PATTERN = /^ndf-home(?:-([1-9]\d*))?$/i;

/** owner/name の name が ndf-home か ndf-home-<番号> か */
export const isNdfHomeName = (repository: string): boolean => NAME_PATTERN.test(repository.slice(repository.indexOf("/") + 1));

/** 使われていない名前。ndf-home が空いていれば ndf-home、無ければ ndf-home-2・ndf-home-3 … の空いている最初のもの */
export function freeNdfHomeName(taken: readonly string[]): string {
  const used = new Set(taken.map((repository) => repository.slice(repository.indexOf("/") + 1).toLowerCase()));
  if (!used.has(NDF_HOME_NAME)) return NDF_HOME_NAME;
  for (let n = 2; ; n++) if (!used.has(`${NDF_HOME_NAME}-${n}`)) return `${NDF_HOME_NAME}-${n}`;
}

/** GitHub の新しいリポジトリのページ。名前・private・持ち主（既定は本人のアカウント @me）を埋めて開く */
export function newPrivateRepositoryUrl(name: string, owner = "@me"): string {
  return `https://github.com/new?${new URLSearchParams({ name, visibility: "private", owner }).toString()}`;
}

/** 見つけた ndf-home の名前のリポジトリ 1 つ。empty は、GitHub の作成のページが足せるファイルのほかに中身が無い */
export type NdfHomeFound = { readonly github_repo: string; readonly mark: NdfHomeMark; readonly empty: boolean; readonly private: boolean };

/**
 * 次にすること。connect は印のある ndf-home を新しく作らずにつなぐ、adopt は空の ndf-home をそのまま使ってよいかを聞く、
 * create は空いている名前で作る。印の無い、中身のあるリポジトリは、つながず（書き込まず）別の名前を出す。
 * current は、別のリポジトリに変えるときの今の ndf-home で、つなぐ候補にせず、使われている名前としてだけ数える
 */
export type NdfHomePlan = { readonly kind: "connect" | "adopt"; readonly github_repo: string } | { readonly kind: "create"; readonly name: string };

/** 同じリポジトリの名前か。GitHub の名前は大文字と小文字を区別しない */
export const isSameRepository = (repository: string, other: string | null): boolean => repository.toLowerCase() === other?.toLowerCase();

const MARKED: ReadonlySet<NdfHomeMark> = new Set(["current", "old", "newer"]);

export function ndfHomePlan(found: readonly NdfHomeFound[], current: string | null = null): NdfHomePlan {
  const usable = found.filter((repository) => repository.private && !isSameRepository(repository.github_repo, current));
  const marked = usable.find((repository) => MARKED.has(repository.mark));
  if (marked !== undefined) return { kind: "connect", github_repo: marked.github_repo };
  const empty = usable.find((repository) => repository.mark === "none" && repository.empty);
  if (empty !== undefined) return { kind: "adopt", github_repo: empty.github_repo };
  return { kind: "create", name: freeNdfHomeName(found.map((repository) => repository.github_repo)) };
}
