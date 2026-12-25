// 動いているセッションへシークレットを渡した知らせの文（docs/nd-factory/detail/secrets.md の「会話への知らせ」）。
// 会話ログには文しか残らないので、組む API と、1 行にたたんで描くフロントが、同じ形をここで持つ。形を変えるときは、会話ログに残る前の形も読めるままにする
import type { SecretRow } from "./rows/secrets.ts";

type SecretKind = SecretRow["kind"];

const HEAD = "このセッションにシークレットが追加されました。値はここに書きません。";
const AGAIN = "次のシークレットは、前に知らせたものをもう一度渡しました。";
const USAGE = "次の Bash の呼び出しと、新しいシェル・ターミナルから環境変数として使えます。動いているサーバーとスーパーバイザーは、起動し直すと読みます。";
const MISSING = " を入れられませんでした。値は SDK とほかの道具から使えます。CLI は次の再開で入れ直します。";
const KIND_WORDS: Readonly<Record<SecretKind, string>> = { env: "環境変数", file: "ファイル（環境変数がパスを持つ）" };
// 種類の前の「ツールの名前 の 何の値か。」は、ツールの分からないものと、会話ログに残る前の形の行には無い
const SECRET_LINE = new RegExp(`^- ([A-Z_][A-Z0-9_]*)（(?:.+。)?(?:${Object.values(KIND_WORDS).join("|")})）`);

/** 知らせに書くシークレット。値は受け取らない。label はツールの名前と何の値か（secret-tools.ts の toolLabelOf）、again は、同じセッションで前に知らせたもの */
export type NoticedSecret = { readonly name: string; readonly kind: SecretKind; readonly label?: string | undefined; readonly description?: string | undefined; readonly again: boolean };

/** 知らせのうち人に見せるもの。names は初めて知らせたシークレットの名前、missing は入れられなかったクラウドの CLI の名前 */
export type SecretsNotice = { readonly names: readonly string[]; readonly missing: readonly string[] };

const lineOf = ({ name, kind, label, description }: NoticedSecret): string => `- ${name}（${label === undefined ? "" : `${label}。`}${KIND_WORDS[kind]}）${description === undefined ? "" : `: ${description}`}`;

/** 知らせの文を組む。AI には、前に知らせたものも名前・ツール・種類・用途を書く */
export function secretsNoticeText(secrets: readonly NoticedSecret[], missing: readonly string[]): string {
  const again = secrets.filter((secret) => secret.again);
  return [
    HEAD,
    ...secrets.filter((secret) => !secret.again).map(lineOf),
    ...(again.length === 0 ? [] : [AGAIN, ...again.map(lineOf)]),
    USAGE,
    ...(missing.length === 0 ? [] : [`${missing.map((cli) => `\`${cli}\``).join("・")}${MISSING}`]),
  ].join("\n");
}

/** 知らせの文から、人に見せるものを読む。知らせの形でなければ null */
export function readSecretsNotice(text: string): SecretsNotice | null {
  const lines = text.trimEnd().split("\n");
  const usage = lines.lastIndexOf(USAGE);
  if (lines[0] !== HEAD || usage === -1) return null;
  const again = lines.indexOf(AGAIN);
  const last = lines.slice(usage + 1).find((line) => line.endsWith(MISSING)) ?? "";
  return {
    names: lines.slice(1, again === -1 ? usage : again).flatMap((line) => SECRET_LINE.exec(line)?.[1] ?? []),
    missing: [...last.matchAll(/`([^`]+)`/g)].map((match) => match[1]!),
  };
}

/** 人に見せるものがあるか。前に知らせたシークレットを渡し直しただけなら無い */
export const hasNews = ({ names, missing }: SecretsNotice): boolean => names.length > 0 || missing.length > 0;
