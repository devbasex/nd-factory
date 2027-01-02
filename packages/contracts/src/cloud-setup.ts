import { z } from "zod";
import files from "../generated/cloud-setup-files.json" with { type: "json" };
import { awsRoleArn, type CloudName, cloudName, gcpProvider, gcpServiceAccount } from "./cloud-federation.ts";
import { sha256 } from "./sha256.ts";

// 準備のスクリプト（docs/nd-factory/detail/secrets.md の「準備のスクリプト」）へ値を埋める関数と、スクリプトが返す結果の文字の読み取り。
// スクリプトの正本は data/cloud-setup/ のシェルで、generate が JSON に束ねる

/** スクリプトが人へ出す文の名前。文は翻訳のファイルが持ち、{{名前}} の値はスクリプトが埋める */
export const SETUP_TEXTS = [
  "stepStart",
  "stepLook",
  "stepServices",
  "stepPool",
  "stepProvider",
  "stepRole",
  "stepPermission",
  "progress",
  "stopped",
  "detail",
  "denied",
  "organization",
  "login",
  "billing",
  "other",
  "missingTool",
  "audience",
  "changed",
  "noProject",
  "chooseProject",
  "account",
  "made",
  "found",
  "permissions",
  "undecided",
  "hidden",
  "reply",
] as const;
type SetupText = (typeof SETUP_TEXTS)[number];

/** この準備が新しく付ける権限。スクリプトの結果に出る名前 */
export const GRANTED: Readonly<Record<CloudName, string>> = { aws: "ReadOnlyAccess", gcp: "roles/viewer" };

type Trust = { readonly issuer: string; readonly subject: string };
export type SetupScript = Trust & {
  readonly cloud: CloudName;
  /** check は調べるだけで、今の様子の JSON を出す。apply は足りない分を作り、結果の文字を出す */
  readonly mode: "check" | "apply";
  /** apply で、check が返した seen。様子が変わっていれば作らずに止まる */
  readonly seen?: string;
  /** スクリプトの頭の注記 */
  readonly notes: readonly string[];
  readonly texts: Readonly<Record<SetupText, string>>;
};

const END = "ND_FACTORY_SETUP";
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** 1 行にし、対話のシェルが読み替える文字（制御文字と感嘆符）を除く。利用者の書いた名前を、注記と頼む文に入れるときに使う */
export const plainLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}!]+/gu, " ").trim();

// 開発者向けの注記を落とす。頼まれた人が読む注記は、notes が表示中の言語で持つ
const bodyOf = (name: keyof typeof files): string =>
  files[name]
    .replace(/(?:^|[ ]+)# .*$/gm, "")
    .split("\n")
    .filter((line) => line !== "")
    .join("\n");

/** シェルにそのまま貼り付けられるスクリプト。全体を 1 つの関数に入れ、貼り付けが途中で切れても半分だけ動かないようにする */
export function setupScript({ cloud, issuer, subject, mode, seen = "", notes, texts }: SetupScript): string {
  const values = { cloud, issuer, subject, mode, seen, ...Object.fromEntries(SETUP_TEXTS.map((name) => [`text_${name}`, plainLine(texts[name])])) };
  return [
    `bash -s <<'${END}'`,
    ...notes.map((note) => `# ${plainLine(note)}`),
    "nd_factory_setup() {",
    ...Object.entries(values).map(([name, value]) => `${name}=${quoted(value)}`),
    bodyOf("common.sh"),
    bodyOf(`${cloud}.sh`),
    "run_setup",
    "}",
    "nd_factory_setup",
    END,
    "",
  ].join("\n");
}

const count = z.int().nonnegative();
const permission = z.string().min(1).max(700);
const candidate = z.object({
  value: z.string(),
  service_account: gcpServiceAccount.nullable(),
  /** この準備が作ったか。作りかけの続きも含む */
  created: z.boolean(),
  permissions: z.array(permission).max(20),
  more_permissions: count,
});
const setupResult = z
  .object({
    cloud: cloudName,
    issuer: z.string(),
    subject: z.string(),
    account: z.object({ number: z.string().regex(/^\d{1,20}$/), id: z.string().regex(/^[a-z0-9.:-]{1,64}$/).nullable() }),
    candidates: z.array(candidate).min(1).max(20),
    more_candidates: count,
    undecided: count,
    /** 読めなかった範囲があり、ほかにも権限があるかもしれない */
    hidden: z.boolean(),
  })
  // 確かめに出す番号と、保存する値の番号が食い違う文字を通さない
  .refine(({ cloud, account, candidates }) =>
    candidates.every(({ value, service_account }) =>
      cloud === "aws"
        ? service_account === null && awsRoleArn.safeParse(value).success && value.startsWith(`arn:aws:iam::${account.number}:`)
        : gcpProvider.safeParse(value).success && value.startsWith(`//iam.googleapis.com/projects/${account.number}/`),
    ),
  );
export type SetupResult = z.infer<typeof setupResult>;
export type SetupCandidate = SetupResult["candidates"][number];

/** 読めない理由。無い・欠けている・版が違う・クラウドが違う・プロジェクトが違う */
export type SetupRefusal = "missing" | "broken" | "version" | "cloud" | "project";
export type SetupReading = { readonly ok: true; readonly result: SetupResult } | { readonly ok: false; readonly refusal: SetupRefusal };

const TOKEN = /nd-factory-result\.v(\d+)\.([\w-]+)\.([0-9a-f]{8})\.end/g;
const utf8 = new TextEncoder();
const checkOf = (payload: string): string => Array.from(sha256(utf8.encode(payload)).slice(0, 4), (byte) => byte.toString(16).padStart(2, "0")).join("");

function decoded(payload: string): SetupResult | null {
  try {
    const bytes = Uint8Array.from(atob(payload.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
    return setupResult.safeParse(JSON.parse(new TextDecoder().decode(bytes))).data ?? null;
  } catch {
    return null;
  }
}

/** 貼り付けた文から、このプロジェクトの結果を読む。前後の文と、途中の空白・改行・引用の印は捨てる。2 つ以上あれば最後のもの */
export function readSetupResult(text: string, { cloud, issuer, subject }: Trust & { readonly cloud: CloudName }): SetupReading {
  const joined = text.replace(/[\s>\p{Cf}]+/gu, "");
  const readings = [...joined.matchAll(TOKEN)].map(([, version, payload = "", check]): SetupReading => {
    if (version !== "1") return { ok: false, refusal: "version" };
    const result = checkOf(payload) === check ? decoded(payload) : null;
    if (result === null) return { ok: false, refusal: "broken" };
    if (result.issuer !== issuer || result.subject !== subject) return { ok: false, refusal: "project" };
    return result.cloud === cloud ? { ok: true, result } : { ok: false, refusal: "cloud" };
  });
  return readings.findLast(({ ok }) => ok) ?? readings.at(-1) ?? { ok: false, refusal: joined.includes("nd-factory-result.v") ? "broken" : "missing" };
}
