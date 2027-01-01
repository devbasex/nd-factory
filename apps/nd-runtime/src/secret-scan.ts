import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { candidateOf, envNameReason, type FoundCandidates, SECRET_CANDIDATES_MAX, type SecretCandidate, type SecretSource, type SecretSourceReader, SECRET_SOURCES } from "@nd-factory/contracts/secret-sources";
import { limited } from "./session-queue-items.ts";

// PC の認証情報の候補を、決めた場所だけから探す（docs/nd-factory/secret-transfer.md の「見つける場所」）。
// 候補には名前・種類・場所・大きさ・推す扱いだけを入れ、値を持たない。読んだ中身は、名前と種類を決めるのに要る所だけを見てその場で捨て、
// ファイルにもログにも書かない。値を読むのは、利用者が確定した後の別の段である

/** export と fish の set -x で決めた環境変数の名前 */
const SHELL_EXPORT = /^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=/;
const FISH_EXPORT = /^\s*set\s+(?:-[A-Za-z]+\s+)*?-[A-Za-z]*x[A-Za-z]*\s+(?:-[A-Za-z]+\s+)*([A-Za-z_][A-Za-z0-9_]*)\b/;
/** AWS の設定のファイルに書いた、長く使えるキー */
const AWS_SECRET_KEY = /^\s*aws_secret_access_key\s*=/im;

/** 読み手が見つけたもの。location は、場所の一覧の 1 行の中のファイル（SSH の鍵）を指すときだけ持つ */
type Found = Omit<Parameters<typeof candidateOf>[0], "location"> & { location?: string };
type Reader = (path: string, source: SecretSource) => Promise<readonly Found[]>;

/** 無い・読めない場所は、候補を出さずに飛ばす */
async function quietly<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

const sizeOf = async (path: string): Promise<number | null> => quietly(async () => {
  const info = await stat(path);
  return info.isFile() ? info.size : null;
});
const exists = async (path: string): Promise<boolean> => (await quietly(() => stat(path))) !== null;

/** ファイル 1 つの候補。ファイルでなければ出さない */
async function fileCandidate(path: string, name: string | null, tool: string | null, reason: (text: string) => Found["reason"]): Promise<readonly Found[]> {
  const bytes = await sizeOf(path);
  if (bytes === null) return [];
  const text = await quietly(() => readFile(path, "utf8"));
  if (text === null) return [];
  return [{ name, kind: "file", bytes, reason: reason(text), tool }];
}

const parseObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const typeOfJson = (text: string): unknown => parseObject(text)?.["type"];

const READERS: Readonly<Record<SecretSourceReader, Reader>> = {
  shell: async (path) => {
    const text = await quietly(() => readFile(path, "utf8"));
    if (text === null) return [];
    const names = text.split("\n").flatMap((line) => line.match(SHELL_EXPORT)?.[1] ?? line.match(FISH_EXPORT)?.[1] ?? []);
    return [...new Set(names)].filter((name) => /^[A-Z_][A-Z0-9_]*$/.test(name)).map((name) => ({ name, kind: "env", bytes: null, reason: envNameReason(name) }));
  },
  aws_config: (path, source) => fileCandidate(path, source.name ?? null, source.tool ?? null, (text) => (AWS_SECRET_KEY.test(text) ? "cloud_key_not_allowed" : "config_file")),
  aws_credentials: (path, source) => fileCandidate(path, null, source.tool ?? null, () => "cloud_key_not_allowed"),
  // 見るのは JSON の type だけ
  gcloud_adc: (path, source) => fileCandidate(path, source.name ?? null, source.tool ?? null, (text) => (typeOfJson(text) === "service_account" ? "cloud_key_not_allowed" : "config_file")),
  config_file: (path, source) => fileCandidate(path, source.name ?? null, source.tool ?? null, () => "config_file"),
  // 値が OS の保管庫にあるものだけを「写せない」で出す。Docker は置き場を環境変数で指すと設定の全体が変わるので、写す候補にしない
  docker: async (path) => {
    const text = await quietly(() => readFile(path, "utf8"));
    if (text === null) return [];
    const config = parseObject(text);
    const keychain = config !== null && (config["credsStore"] !== undefined || config["credHelpers"] !== undefined);
    return keychain ? [{ name: null, kind: "file", bytes: null, reason: "os_keychain" }] : [];
  },
  // 対になる公開鍵がある秘密鍵だけ。はじめは選ばない
  ssh: async (path, source) => {
    const files = await quietly(() => readdir(path));
    if (files === null) return [];
    const keys = files.filter((file) => !file.endsWith(".pub") && files.includes(`${file}.pub`)).sort();
    const found = await Promise.all(keys.map(async (key) => ({ key, bytes: await sizeOf(join(path, key)) })));
    return found.flatMap(({ key, bytes }): Found[] => (bytes === null ? [] : [{ name: source.name ?? null, kind: "file", bytes, reason: "ssh_key", tool: source.tool ?? null, location: `${source.path}/${key}` }]));
  },
  login: async (path, source) => ((await exists(path)) ? [{ name: null, kind: "file", bytes: null, reason: "session_login", tool: source.tool ?? null }] : []),
  ndf_auth: async (path, source) => ((await exists(path)) ? [{ name: null, kind: "file", bytes: null, reason: "ndf_auth", tool: source.tool ?? null }] : []),
};

/** 決めた場所だけを読み、候補を返す。home は nd ランタイムを入れた OS ユーザーのホーム。同じ名前の環境変数は、先に見つけた場所の 1 件にする。上限で切ったら、載せなかった数を付ける */
export async function scanSecretCandidates(home: string, sources: readonly SecretSource[] = SECRET_SOURCES): Promise<FoundCandidates> {
  const candidates: SecretCandidate[] = [];
  const envNames = new Set<string>();
  for (const source of sources) {
    const path = join(home, source.path.slice(2));
    for (const found of await READERS[source.reader](path, source)) {
      if (found.kind === "env" && found.name !== null) {
        if (envNames.has(found.name)) continue;
        envNames.add(found.name);
      }
      candidates.push(candidateOf({ ...found, location: found.location ?? source.path }));
    }
  }
  const { kept, rest } = limited(candidates, SECRET_CANDIDATES_MAX);
  return { candidates: kept, ...(rest === 0 ? {} : { candidates_rest: rest }) };
}
