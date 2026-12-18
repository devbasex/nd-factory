import { spawn } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { access, chmod, constants, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { keyStorage } from "@nd-factory/contracts/rows/local";
import { derToRaw } from "@nd-factory/core/dpop";
import type { JWK } from "jose";
import type { z } from "zod";
import { writeFileAtomic } from "./state.ts";

// 端末キー（P-256）の保管庫。保管庫ごとの違いをこのファイルに閉じ込め、ほかの部分は署名器
// （バイト列を受けて ES256 の 64 バイトの署名を返す関数）だけを見る。どの保管庫も子プロセスで呼び、ネイティブの addon は使わない

/** 保管庫の種類。許す値は契約（`keyStorage`）を正とする */
export type KeyStoreKind = z.infer<typeof keyStorage>;
export type Signer = (data: Uint8Array) => Promise<Uint8Array>;

/** 状態ディレクトリの中の端末キーのファイル名（保管庫ごと） */
export const KEY_FILES: Readonly<Record<KeyStoreKind, string>> = {
  secure_enclave: "device-key.se",
  tpm: "device-key.tpm.pem",
  file: "device-key.jwk",
};
const HELPER_SOURCE_FILE = "se-helper.swift";
const HELPER_BINARY = "se-helper";

type RunResult = { code: number; stdout: Uint8Array; stderr: string };
/** 子プロセスを打つ。終了コードで返し、起動できないときだけ投げる。標準入力に `input` を渡せる */
type Runner = (command: string, args: readonly string[], input?: Uint8Array) => Promise<RunResult>;

export type KeyDeps = {
  run?: Runner;
  /** 既定は `openssl`。テストが偽の実行ファイルへ差し替える */
  openssl?: string;
  /** 既定は `swiftc` */
  swiftc?: string;
};

export type KeyStoreProbe = {
  arch: string;
  isWsl(): Promise<boolean>;
  tpmDeviceUsable(): Promise<boolean>;
  tpmProviderLoads(): Promise<boolean>;
  /** macOS: Swift のヘルパーをビルドできる */
  helperAvailable(): Promise<boolean>;
};

const defaultRunner: Runner = (command, args, input) =>
  new Promise<RunResult>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", reject);
    child.stdin.on("error", () => undefined); // 入力を読まずに終わった子の EPIPE は終了コードで見る
    child.once("close", (code) => {
      resolve({ code: code ?? 1, stdout: new Uint8Array(Buffer.concat(out)), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.end(input === undefined ? undefined : Buffer.from(input));
  });

/** macOS で Apple Silicon かつヘルパーをビルドできれば `secure_enclave`。Linux で WSL2 でなく、TPM のデバイスと `tpm2` のプロバイダが使えれば `tpm`。ほかは `file` */
export async function detectKeyStore(platform: NodeJS.Platform, probe: KeyStoreProbe): Promise<KeyStoreKind> {
  if (platform === "darwin") {
    return probe.arch === "arm64" && (await probe.helperAvailable()) ? "secure_enclave" : "file";
  }
  if (platform === "linux") {
    // WSL2 は TPM の有無を見ない
    if (await probe.isWsl()) return "file";
    if ((await probe.tpmDeviceUsable()) && (await probe.tpmProviderLoads())) return "tpm";
  }
  return "file";
}

/** 本物の検出の材料。WSL2・TPM のデバイス・`tpm2` のプロバイダ・ヘルパーのビルドを調べる */
export function createProbe(opts: { env: NodeJS.ProcessEnv; dir: string; source: string; deps?: KeyDeps }): KeyStoreProbe {
  const run = opts.deps?.run ?? defaultRunner;
  const openssl = opts.deps?.openssl ?? "openssl";
  return {
    arch: process.arch,
    isWsl: async () => {
      if (typeof opts.env.WSL_DISTRO_NAME === "string" && opts.env.WSL_DISTRO_NAME !== "") return true;
      try {
        return /microsoft/i.test(await readFile("/proc/version", "utf8"));
      } catch {
        return false;
      }
    },
    tpmDeviceUsable: async () => {
      try {
        await access("/dev/tpmrm0", constants.R_OK | constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    tpmProviderLoads: async () => {
      try {
        return (await run(openssl, ["list", "-providers", "-provider", "tpm2", "-provider", "default"])).code === 0;
      } catch {
        return false;
      }
    },
    helperAvailable: async () => (await buildHelper(opts.dir, opts.source, opts.deps)) !== null,
  };
}

/** Swift のソースを状態ディレクトリへ書き、`swiftc` でビルドして実行ファイルのパスを返す。`swiftc` が無いかビルドに失敗すれば null */
export async function buildHelper(dir: string, source: string, deps: KeyDeps = {}): Promise<string | null> {
  const run = deps.run ?? defaultRunner;
  const sourcePath = join(dir, HELPER_SOURCE_FILE);
  const binaryPath = join(dir, HELPER_BINARY);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(sourcePath, source, 0o600);
  try {
    const result = await run(deps.swiftc ?? "swiftc", ["-O", "-o", binaryPath, sourcePath]);
    return result.code === 0 ? binaryPath : null;
  } catch {
    return null;
  }
}

/** 保管庫ごとに P-256 のキーを作り、公開鍵の JWK を返す。秘密の部分は保管庫のファイル（0600）に置く */
export async function createDeviceKey(store: KeyStoreKind, dir: string, deps: KeyDeps = {}): Promise<JWK> {
  const run = deps.run ?? defaultRunner;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, KEY_FILES[store]);
  if (store === "file") {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    await writeFileAtomic(keyPath, JSON.stringify(privateJwk), 0o600);
    return publicOf(privateJwk as JWK);
  }
  if (store === "secure_enclave") {
    const result = await mustRun(run, join(dir, HELPER_BINARY), ["create", keyPath]);
    await chmod(keyPath, 0o600);
    return publicOf(JSON.parse(Buffer.from(result.stdout).toString("utf8")) as JWK);
  }
  const openssl = deps.openssl ?? "openssl";
  await mustRun(run, openssl, [
    "genpkey", "-provider", "tpm2", "-provider", "default", "-algorithm", "EC", "-pkeyopt", "group:P-256", "-out", keyPath,
  ]);
  await chmod(keyPath, 0o600);
  const pub = await mustRun(run, openssl, [
    "pkey", "-provider", "tpm2", "-provider", "default", "-in", keyPath, "-pubout", "-outform", "DER",
  ]);
  const jwk = createPublicKey({ key: Buffer.from(pub.stdout), format: "der", type: "spki" }).export({ format: "jwk" });
  return publicOf(jwk as JWK);
}

/**
 * 端末キーで署名できない（#1129）。ほかの想定外の失敗と分けて記録し、`status` に直し方を出すために、保管庫の種類と理由を持つ。
 * `detail` は保管庫の標準エラーの先頭か、失敗の種類だけにする（標準出力は署名や鍵の材料を含み得るので入れない。キーのファイルのパスも入れない）
 */
export class SigningError extends Error {
  readonly keyStorage: KeyStoreKind;
  readonly detail: string;
  constructor(keyStorage: KeyStoreKind, detail: string, options?: ErrorOptions) {
    super(`端末キー（${keyStorage}）で署名できません: ${detail}`, options);
    this.name = "SigningError";
    this.keyStorage = keyStorage;
    this.detail = detail;
  }
}

/** 署名の失敗の理由。子プロセスの失敗は終了コードと標準エラーの先頭、ファイルの失敗はその種類（`ENOENT` など。パスを含めない） */
function failureDetail(error: unknown): string {
  if (error instanceof CommandFailed) return `終了コード ${error.code}: ${error.stderrHead}`;
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return error instanceof Error ? error.message.slice(0, STDERR_HEAD_CHARS) : "unknown";
}

/** 保管庫ごとの署名器。どれも、受けたバイト列（JWS の署名入力）の SHA-256 に P-256 の ECDSA で署名し、r と s の 64 バイトを返す。失敗は `SigningError` にする */
export function loadSigner(store: KeyStoreKind, dir: string, deps: KeyDeps = {}): Signer {
  const sign = storeSigner(store, dir, deps);
  return async (data) => {
    try {
      return await sign(data);
    } catch (error) {
      throw new SigningError(store, failureDetail(error), { cause: error });
    }
  };
}

function storeSigner(store: KeyStoreKind, dir: string, deps: KeyDeps): Signer {
  const run = deps.run ?? defaultRunner;
  const keyPath = join(dir, KEY_FILES[store]);
  if (store === "file") {
    let key: ReturnType<typeof importSigningKey> | undefined;
    return async (data) => {
      key ??= importSigningKey(keyPath);
      return new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await key, data as Uint8Array<ArrayBuffer>),
      );
    };
  }
  if (store === "secure_enclave") {
    return async (data) => {
      const result = await mustRun(run, join(dir, HELPER_BINARY), ["sign", keyPath], data);
      if (result.stdout.length !== 64) throw new Error("Secure Enclave のヘルパーが 64 バイトの署名を返しません");
      return result.stdout;
    };
  }
  return async (data) => {
    // `openssl pkeyutl -sign` は ECDSA の入力を要約値として扱い、SHA-256 を自分では掛けない。
    // そのため SHA-256 は nd ランタイムが求めて渡す（そうしないと ES256 の署名にならない）
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));
    const result = await mustRun(
      run,
      deps.openssl ?? "openssl",
      ["pkeyutl", "-provider", "tpm2", "-provider", "default", "-sign", "-inkey", keyPath, "-pkeyopt", "digest:sha256"],
      digest,
    );
    return derToRaw(result.stdout);
  };
}

function importSigningKey(keyPath: string) {
  return readFile(keyPath, "utf8").then((text) =>
    crypto.subtle.importKey("jwk", JSON.parse(text) as JWK, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]),
  );
}

/** `bundle` が定数として入れる Swift のヘルパーのソース。束ねない実行（テスト）では、ファイルから読む */
declare const __ND_SE_HELPER_SOURCE__: string | undefined;
export async function helperSource(): Promise<string> {
  if (typeof __ND_SE_HELPER_SOURCE__ === "string") return __ND_SE_HELPER_SOURCE__;
  return await readFile(new URL("../helpers/se-helper.swift", import.meta.url), "utf8");
}

/** 秘密の部分を落として、公開鍵の JWK（kty・crv・x・y）にする */
function publicOf(jwk: JWK): JWK {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new Error("P-256 の公開鍵を読み取れません");
  }
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

/** 標準エラーのうち、失敗の理由として出す長さ */
const STDERR_HEAD_CHARS = 200;

/** 子プロセスが 0 以外で終わった。標準出力は署名や鍵の材料を含み得るので、標準エラーの先頭だけを持つ */
class CommandFailed extends Error {
  readonly code: number;
  readonly stderrHead: string;
  constructor(command: string, code: number, stderr: string) {
    const stderrHead = stderr.trim().slice(0, STDERR_HEAD_CHARS);
    super(`${command} が終了コード ${code} で失敗しました: ${stderrHead}`);
    this.code = code;
    this.stderrHead = stderrHead;
  }
}

async function mustRun(run: Runner, command: string, args: readonly string[], input?: Uint8Array): Promise<RunResult> {
  const result = await run(command, args, input);
  if (result.code !== 0) throw new CommandFailed(command, result.code, result.stderr);
  return result;
}
