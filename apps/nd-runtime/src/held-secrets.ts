import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import type { HeldTransferOrder, SecretTransferValue } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_TRANSFER_DELIVER_SECONDS } from "@nd-factory/contracts/rows/local";
import { SETTING_PLAN_TTL_SECONDS } from "@nd-factory/contracts/rows/local/setting-proposals";
import { SECRET_VALUE_MAX_BYTES, secretName } from "@nd-factory/contracts/rows/secrets";
import type { SettingRefusalCode } from "@nd-factory/contracts/setting-refusals";
import { createClock } from "@nd-factory/core/clock";
import { newId } from "@nd-factory/core/ids";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { SECRETS_DIR } from "./development-api.ts";
import { checkedValue } from "./secret-read.ts";
import { isErrno } from "./state.ts";

// 預けた値（docs/nd-factory/mission-setting-plans.md の「預けた値を使う登録の案」）。コンテナの中の `nd-settings hold` がメモリの上に置き、
// 本人が確定した後に、nd ランタイムが読んで送り、登録できたら消す。値は、標準出力・標準エラー・ログ・エラーの文のどこにも出さない

/** コンテナの中の、預けた値の置き場。親はメモリの上（session-secrets.ts の SECRETS_TMPFS）にあり、コンテナが止まると消える */
const heldDirIn = (secretsDir: string): string => `${secretsDir}/held`;
const HELD_DIR = heldDirIn(SECRETS_DIR);
/** 預けた値を残す長さ（分）。案の期限に、期限の間際に確定した値を送れる長さを足す。案を出すと、そこから数え直す */
const KEEP_MINUTES = (SETTING_PLAN_TTL_SECONDS + SECRET_TRANSFER_DELIVER_SECONDS) / 60;
const READ_TIMEOUT_MS = 30_000;
/** 読む手順が、値が無いことを知らせる終了コード */
const MISSING_CODE = 3;

/** 残す長さを過ぎた値を消すシェルの文。依頼を見に行くたびに打つので、預けた値が無ければ何も起こさない */
export const heldSweepScript = (dir: string = HELD_DIR): string =>
  `for held in "${dir}"/hld_*; do [ -f "$held" ] && find "$held" -mmin +${KEEP_MINUTES} -exec rm -f {} +; done 2>/dev/null`;

// ---- コンテナの中のコマンド ----

/** 値の出どころ。コマンドの標準出力か、ファイル */
export type HeldSource = { readonly command: string; readonly args: readonly string[] } | { readonly file: string };
/** 断った理由（setting-refusals.ts のコード）。detail は、値を含まない補足 */
type HoldRefusal = { readonly refusal: SettingRefusalCode; readonly detail?: string };

/** 引数をそのまま出すだけのコマンド。値を引数に書くことになるので受けない */
const PRINTS_ARGUMENTS = new Set(["echo", "printf"]);

/** `hold` の引数を読む。形が違えば null。書かれた文字は値かもしれないので、誤りの文に使わない */
export function readHoldArgs(args: readonly string[]): HeldSource | null {
  const at = args.indexOf("--");
  const [command, ...rest] = at < 0 ? [] : args.slice(at + 1);
  try {
    const { values } = parseArgs({ args: at < 0 ? [...args] : args.slice(0, at), options: { name: { type: "string" }, from: { type: "string" } }, strict: true });
    if (!secretName.safeParse(values.name).success) return null;
    if (at < 0) return values.from === undefined ? null : { file: values.from };
    return values.from !== undefined || command === undefined || PRINTS_ARGUMENTS.has(basename(command)) ? null : { command, args: rest };
  } catch {
    return null;
  }
}

/** コマンドの標準出力から、末尾の改行を 1 つ落とした値。上限を超えたら、コマンドを止めて読むのをやめる */
async function outputOf({ command, args }: Extract<HeldSource, { command: string }>): Promise<Buffer | HoldRefusal> {
  const chunks: Buffer[] = [];
  let size = 0;
  const takeStdout = (chunk: Buffer): boolean => {
    chunks.push(chunk);
    size += chunk.length;
    return size <= SECRET_VALUE_MAX_BYTES + 1;
  };
  const result = await createCommandRunner(command)(args, { takeStdout }).catch(() => null);
  if (result === null) return { refusal: "hold_command_not_started" };
  if (result.code !== 0) return { refusal: "hold_command_failed", detail: `終了コード: ${result.code}` };
  const output = Buffer.concat(chunks);
  return output.at(-1) === 0x0a ? output.subarray(0, -1) : output;
}

/** ファイルの中身。上限を 1 バイト超えた所で読むのをやめる */
async function contentOf(file: string): Promise<Buffer | HoldRefusal> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of createReadStream(file, { end: SECRET_VALUE_MAX_BYTES })) chunks.push(chunk as Buffer);
  } catch {
    return { refusal: "hold_file_unreadable" };
  }
  return Buffer.concat(chunks);
}

/** 登録できる文字列。UTF-8 でなければ null（置き換わった文字を登録しない） */
function textOf(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** 値を取り出して置き場へ預け、預けた ID と大きさを返す */
export async function holdValue(source: HeldSource, dir: string = HELD_DIR): Promise<{ readonly held: string; readonly held_bytes: number } | HoldRefusal> {
  const value = "file" in source ? await contentOf(source.file) : await outputOf(source);
  if ("refusal" in value) return value;
  if (value.length === 0) return { refusal: "hold_value_empty" };
  if (value.length > SECRET_VALUE_MAX_BYTES) return { refusal: "hold_value_too_large" };
  if (value.includes(0) || textOf(value) === null) return { refusal: "hold_value_not_text" };
  const held = newId("hld", createClock());
  const path = join(dir, held);
  try {
    // 親は作らない。無ければメモリの上の置き場が無いコンテナで、作るとディスクに書いてしまう
    await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
      if (!isErrno(error, "EEXIST")) throw error;
    });
    await writeFile(path, value, { mode: 0o600, flag: "wx" });
  } catch {
    await rm(path, { force: true }).catch(() => undefined);
    return { refusal: "hold_place_unavailable" };
  }
  return { held, held_bytes: value.length };
}

/** 預けた値の大きさ。もう無ければ null */
export const heldBytesOf = async (held: string, dir: string = HELD_DIR): Promise<number | null> => (await stat(join(dir, held)).catch(() => null))?.size ?? null;

/** 預けた値のすべて。書く中身と照らす hook（settings-hooks.ts）が使う。預けた値が無ければ空 */
export async function heldValuesIn(secretsDir: string): Promise<readonly string[]> {
  const dir = heldDirIn(secretsDir);
  const names = await readdir(dir).catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  });
  return await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
}

/** 案に使った値を、案の期限まで残す。その間に消えていても、確定のときに分かる */
export async function keepHeld(held: string, dir: string = HELD_DIR): Promise<void> {
  const now = new Date(createClock().epochMs());
  await utimes(join(dir, held), now, now).catch(() => undefined);
}

// ---- nd ランタイムの側 ----

/** 値のあるコンテナ。gone は止まっていて値がもう無い、unknown は Docker に聞けないか一時停止の間で、値が残っているかもしれない */
export type HeldPlace = { readonly run: CommandRunner } | "gone" | "unknown";

const READ_SCRIPT = `[ -f "$1" ] || exit ${MISSING_CODE}; head -c ${SECRET_VALUE_MAX_BYTES + 1} "$1" | base64`;

/** 本人が確定した預けた値を、送る直前に読む。読めなければ理由を返す */
export async function readHeldValue(place: HeldPlace, { held }: Pick<HeldTransferOrder, "held">): Promise<SecretTransferValue> {
  if (place === "gone") return { index: 0, problem: "held_value_missing" };
  const result = place === "unknown" ? null : await place.run(["-c", READ_SCRIPT, "sh", `${HELD_DIR}/${held}`], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  if (result?.code === MISSING_CODE) return { index: 0, problem: "held_value_missing" };
  return checkedValue(0, result?.code === 0 ? textOf(Buffer.from(result.stdout, "base64")) : null);
}

/** 登録できた値を消す。消せなければ偽（残す長さを過ぎると消える） */
export async function dropHeldValue(place: HeldPlace, { held }: Pick<HeldTransferOrder, "held">): Promise<boolean> {
  if (typeof place === "string") return place === "gone";
  const result = await place.run(["-c", 'rm -f "$1"', "sh", `${HELD_DIR}/${held}`], { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  return result?.code === 0;
}
