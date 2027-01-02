import { z } from "zod";

// 許可されたドメイン（#770）の形と照合。API は登録の形を、フロントは押したリンクの照合をここで決める

// ホスト名は URL が解釈した後の形（小文字・punycode）。最後のラベルが英字で始まるので、IP アドレスと 1 語だけの名前は合わない。
// 長さは、ラベルの字数（DNS の 63 字）と段の数で抑える
const HOST = String.raw`(?:[a-z0-9_-]{1,63}\.){1,9}[a-z][a-z0-9-]{1,62}`;
const HOST_NAME = new RegExp(`^${HOST}$`);
const WILDCARD = "*.";

/** ホスト名 1 つ。サブドメインを含める印（*.）は受けない */
export const hostName = z.string().regex(HOST_NAME);

/** 登録する値。ホスト名か、サブドメインも含める *.<ホスト名> */
export const allowedDomain = z
  .string()
  .min(1)
  .regex(new RegExp(String.raw`^(?:\*\.)?${HOST}$`));

/** 確認を省ける URL のホスト名。https: でない・ユーザー名かポートがある・IP アドレス・手元のマシンなら null（毎回確かめる） */
export function allowableHostOf(href: string): string | null {
  if (!URL.canParse(href)) return null;
  const { protocol, username, password, port, hostname } = new URL(href);
  if (protocol !== "https:" || username !== "" || password !== "" || port !== "") return null;
  return HOST_NAME.test(hostname) && !hostname.endsWith(".localhost") ? hostname : null;
}

/** 人が書いた文字を登録する値にする。ドメインだけの文字でなければ null */
export function allowedDomainOf(input: string): string | null {
  const text = input.trim();
  const wildcard = text.startsWith(WILDCARD);
  const name = wildcard ? text.slice(WILDCARD.length) : text;
  // URL の区切りを含む文字は、ドメインでなく URL の一部なので直さずに断る
  if (/[\s/\\:@?#%*]/.test(name)) return null;
  const host = allowableHostOf(`https://${name}`);
  return host === null ? null : `${wildcard ? WILDCARD : ""}${host}`;
}

/** 許可されたドメインの URL か。*.<ホスト名> は、そのホスト名自身とサブドメインに合う */
export function isAllowedUrl(href: string, domains: readonly string[]): boolean {
  const host = allowableHostOf(href);
  if (host === null) return false;
  return domains.some((domain) => (domain.startsWith(WILDCARD) ? host === domain.slice(WILDCARD.length) || host.endsWith(domain.slice(1)) : host === domain));
}
