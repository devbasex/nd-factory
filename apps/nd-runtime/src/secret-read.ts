import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SecretTransferOrderEntry, SecretTransferValue } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { newTokenSecret } from "@nd-factory/core/ids";

// PC から転送で、利用者が確定した候補の値だけを読む（docs/nd-factory/secret-transfer.md の「値の届け方」の「値を読む時」と、環境変数の値の読み方）。
// 読むのは、サーバーから確定を受け取った後の、その候補だけ。読んだ値は送る要求の本文にだけ使い、ファイルにもログにも書かない

/** ログインのシェルを待つ長さ（ミリ秒） */
const SHELL_TIMEOUT_MS = 10_000;
/** 名前でコマンドを組むので、この形の名前だけを入れる（ほかの命令を入れられない） */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** 行に書いた値。export NAME=値 の形で、引用符で囲んだものも受ける */
const assignment = (name: string): RegExp => new RegExp(`^\\s*export\\s+${name}=(.*)$`);

/** ログインのシェルを起こして、名前ごとの値を返す。読めなかった名前は持たない */
export type ShellReader = (names: readonly string[]) => Promise<ReadonlyMap<string, string>>;

const bytesOf = (value: string): number => Buffer.byteLength(value, "utf8");

/**
 * 利用者のログインのシェル（$SHELL）を、ログインと対話の印を付けて非対話で 1 回起こし、確定した名前の値だけを NUL で区切って標準出力へ返させる。
 * 設定のファイルが標準出力へ書いた文と区別するため、1 回だけの印の後ろだけを読む。標準入力は閉じ、10 秒で打ち切る
 */
export function loginShellReader(shell: string | undefined, home: string, timeoutMs: number = SHELL_TIMEOUT_MS): ShellReader {
  return async (names) => {
    const asked = names.filter((name) => ENV_NAME.test(name));
    if (asked.length === 0) return new Map();
    const mark = `ND_SECRET_TRANSFER_${newTokenSecret()}`;
    // printenv は fish・bash・zsh のどれでも同じに動き、無い名前では何も書かない
    const script = [`printf '%s\\0' ${mark}`, ...asked.map((name) => `printenv ${name}; printf '\\0'`)].join("; ");
    const output = await new Promise<string | null>((resolve) => {
      // 設定が起こした子（sleep など）も一緒に止められるよう、別のプロセスグループで起こす
      const child = spawn(shell ?? "/bin/sh", ["-l", "-i", "-c", script], { cwd: home, stdio: ["ignore", "pipe", "ignore"], detached: true, env: { ...process.env, HOME: home } });
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // もう終わっている
        }
        resolve(null);
      }, timeoutMs);
      const done = (value: string | null): void => {
        clearTimeout(timer);
        resolve(value);
      };
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", () => done(null));
      child.on("close", (code) => done(code === null ? null : Buffer.concat(chunks).toString("utf8")));
    });
    if (output === null) return new Map();
    const start = output.lastIndexOf(`${mark}\0`);
    if (start === -1) return new Map();
    const parts = output.slice(start + mark.length + 1).split("\0");
    const found = new Map<string, string>();
    asked.forEach((name, i) => {
      // printenv が足した末尾の改行を 1 つだけ外す
      const value = parts[i]?.replace(/\n$/, "") ?? "";
      if (value !== "") found.set(name, value);
    });
    return found;
  };
}

/** シェルで読めなかったときの、行に書いた値。$ と ` を含まない、そのままの文字列だけを使う（推測した値を送らない） */
async function literalValue(path: string, name: string): Promise<string | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return null;
  const line = text.split("\n").map((l) => l.match(assignment(name))?.[1]?.trim()).findLast((v) => v !== undefined);
  if (line === undefined) return null;
  const quoted = line.match(/^"([^"]*)"$/) ?? line.match(/^'([^']*)'$/);
  const value = quoted?.[1] ?? line;
  if (value === "" || /[$`]/.test(value)) return null;
  // 引用符の無い値に空白があれば、後ろに注釈か別の命令があるので使わない
  return quoted === null && /\s/.test(value) ? null : value;
}

const homePath = (home: string, location: string): string => join(home, location.slice(2));

const problem = (index: number, kind: "unreadable" | "value_too_long"): SecretTransferValue => ({ index, problem: kind });
// 送れる値か。上限を超えた値と、環境変数に入れられない NUL を含む値は送らない
export function checkedValue(index: number, value: string | null): SecretTransferValue {
  if (value === null || value === "" || value.includes("\0")) return problem(index, "unreadable");
  return bytesOf(value) > SECRET_VALUE_MAX_BYTES ? problem(index, "value_too_long") : { index, value };
}

/** 確定した候補の値を読む。環境変数はシェルを 1 回だけ起こしてまとめて読み、ファイルは中身を読む。読めない候補は problem で返す */
export async function readTransferValues(home: string, entries: readonly SecretTransferOrderEntry[], shell: ShellReader): Promise<SecretTransferValue[]> {
  const envNames = entries.flatMap((entry) => (entry.kind === "env" && entry.source_name !== null ? [entry.source_name] : []));
  const fromShell = envNames.length === 0 ? new Map<string, string>() : await shell(envNames);
  const values: SecretTransferValue[] = [];
  for (const entry of entries) {
    const path = homePath(home, entry.location);
    if (entry.kind === "file") {
      values.push(checkedValue(entry.index, await readFile(path, "utf8").catch(() => null)));
      continue;
    }
    const name = entry.source_name;
    values.push(checkedValue(entry.index, name === null ? null : (fromShell.get(name) ?? (await literalValue(path, name)))));
  }
  return values;
}
