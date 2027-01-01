import { z } from "zod";
import data from "../data/secret-sources.json" with { type: "json" };
import { restCount } from "./rows/common.ts";
import { SECRET_VALUE_MAX_BYTES, secretDelivery, secretKind, secretName } from "./rows/secrets.ts";
import { nameRefusal } from "./secret-rules.ts";
import { SECRET_TOOLS, toolOfName } from "./secret-tools.ts";

// PC の認証情報を転送するときに、nd ランタイムが探す場所と、候補ごとに推す扱い（docs/nd-factory/secret-transfer.md の「見つける場所」「推す扱い」）。
// 正本は data/secret-sources.json で、読み込むときに形を照合する。判定は名前と種類と場所だけで行い、値は使わない。
// フロントも読むので node: の組み込みを使わない

/** nd ランタイムの読み手。足すときは、この一覧と nd ランタイムに読み手を 1 つずつ足す */
export const secretSourceReader = z.enum(["shell", "aws_config", "aws_credentials", "gcloud_adc", "config_file", "docker", "ssh", "login", "ndf_auth"]);
export type SecretSourceReader = z.infer<typeof secretSourceReader>;

/** ホームからの場所。`~/` で始め、`..` を含まない */
export const secretLocation = z
  .string()
  .max(256)
  .regex(/^~\/[^\0]+$/)
  .refine((path) => !path.split("/").includes(".."), { message: ".. を含まない" });

const toolIds = new Set(SECRET_TOOLS.map((tool) => tool.id));
const source = z.strictObject({
  reader: secretSourceReader,
  path: secretLocation,
  // ファイルの候補を登録する名前（ファイルの置き場を指す環境変数）
  name: secretName.optional(),
  // 登録で選べるツールの id。渡し方の初期値と、フロントの案内に使う
  tool: z.string().refine((id) => toolIds.has(id), { message: "secret-tools.json に無い id" }).optional(),
});
export type SecretSource = z.infer<typeof source>;

const parsed = z
  .strictObject({
    sources: z.array(source).min(1),
    secret_suffixes: z.array(z.string().regex(/^_[A-Z0-9_]+$/)).min(1),
    unneeded_names: z.array(secretName),
    unneeded_prefixes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*_$/)),
  })
  .refine(({ sources }) => new Set(sources.map((s) => s.path)).size === sources.length, { message: "path が重なる" })
  .parse(data);

export const SECRET_SOURCES: readonly SecretSource[] = parsed.sources;

/** 1 回で探して出す候補の数の上限 */
export const SECRET_CANDIDATES_MAX = 256;

/** 推す扱い。写す・セッションでログインする・写せない・要らない */
export const secretAdvice = z.enum(["copy", "login", "refused", "unneeded"]);
export type SecretAdvice = z.infer<typeof secretAdvice>;

/** 推す扱いの理由。フロントは理由ごとに文と代わりの方法を出す */
export const secretAdviceReason = z.enum([
  "known_tool",
  "secret_suffix",
  "config_file",
  "ssh_key",
  "session_login",
  "name_not_allowed",
  "cloud_key_not_allowed",
  "value_too_long",
  "ndf_auth",
  "os_keychain",
  "local_setting",
  "not_secret_like",
]);
export type SecretAdviceReason = z.infer<typeof secretAdviceReason>;

const ADVICE_OF: Readonly<Record<SecretAdviceReason, SecretAdvice>> = {
  known_tool: "copy",
  secret_suffix: "copy",
  config_file: "copy",
  ssh_key: "copy",
  session_login: "login",
  name_not_allowed: "refused",
  cloud_key_not_allowed: "refused",
  value_too_long: "refused",
  ndf_auth: "refused",
  os_keychain: "refused",
  local_setting: "unneeded",
  not_secret_like: "unneeded",
};

/**
 * 候補 1 件。値の欄は形の上で持たない。name は登録する名前で、ログインと NDF の認証の候補は null。
 * bytes はファイルの大きさで、環境変数は null（値を評価しないと分からないため）。selected はフロントで選んだ状態で始めるか
 */
export const secretCandidate = z.strictObject({
  name: secretName.nullable(),
  kind: secretKind,
  location: secretLocation,
  bytes: z.int().min(0).nullable(),
  advice: secretAdvice,
  reason: secretAdviceReason,
  tool: z.string().nullable(),
  delivery: secretDelivery,
  selected: z.boolean(),
});
export type SecretCandidate = z.infer<typeof secretCandidate>;

/** 探して見つけた候補の欄。candidates_rest は、上限で切って載せなかった候補の数 */
export const foundCandidatesShape = { candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX), candidates_rest: restCount };
export type FoundCandidates = { readonly candidates: SecretCandidate[]; readonly candidates_rest?: number | undefined };

const deliveryOf = (tool: string | null): z.infer<typeof secretDelivery> => {
  const found = SECRET_TOOLS.find((t) => t.id === tool);
  return found !== undefined && "delivery" in found ? found.delivery : "ask";
};

/** 理由から候補を作る。選んで始めるのは「写す」だけで、SSH の秘密鍵は選ばずに始める */
export function candidateOf(given: { name: string | null; kind: SecretCandidate["kind"]; location: string; bytes: number | null; reason: SecretAdviceReason; tool?: string | null | undefined }): SecretCandidate {
  const tool = given.tool ?? (given.name === null ? null : toolOfName(given.name));
  // 上限を超えるファイルは写せない
  const reason = given.bytes !== null && given.bytes > SECRET_VALUE_MAX_BYTES && ADVICE_OF[given.reason] === "copy" ? "value_too_long" : given.reason;
  const advice = ADVICE_OF[reason];
  return secretCandidate.parse({ name: given.name, kind: given.kind, location: given.location, bytes: given.bytes, advice, reason, tool, delivery: deliveryOf(tool), selected: advice === "copy" && reason !== "ssh_key" });
}

/** 環境変数の名前の推す扱いの理由。要らない名前 → 断る名前 → 登録で選べるツール → 秘密らしい語尾 の順に当てる */
export function envNameReason(name: string): SecretAdviceReason {
  if (parsed.unneeded_names.includes(name) || parsed.unneeded_prefixes.some((prefix) => name.startsWith(prefix))) return "local_setting";
  const refused = nameRefusal(name);
  if (refused !== null) return refused;
  if (toolOfName(name) !== null) return "known_tool";
  return parsed.secret_suffixes.some((suffix) => name.endsWith(suffix)) ? "secret_suffix" : "not_secret_like";
}
