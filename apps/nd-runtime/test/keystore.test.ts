import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDpopProof, derToRaw } from "@nd-factory/core/dpop";
import type { JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "../src/keys.ts";
import {
  buildHelper,
  createDeviceKey,
  createProbe,
  detectKeyStore,
  KEY_FILES,
  loadSigner,
  SigningError,
  type KeyStoreProbe,
  type Signer,
} from "../src/keystore.ts";
import { readState, writeState } from "../src/state.ts";
import { fakeIo, MACHINE_ID, TOKEN, verifyProof } from "./support.ts";

let root: string;
let dir: string;
let bin: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-keystore-"));
  dir = join(root, "state");
  bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function probeOf(over: Partial<Record<keyof Omit<KeyStoreProbe, "arch">, boolean>> & { arch?: string } = {}): KeyStoreProbe {
  return {
    arch: over.arch ?? "arm64",
    isWsl: async () => over.isWsl ?? false,
    tpmDeviceUsable: async () => over.tpmDeviceUsable ?? false,
    tpmProviderLoads: async () => over.tpmProviderLoads ?? false,
    helperAvailable: async () => over.helperAvailable ?? false,
  };
}

async function writeExecutable(name: string, text: string): Promise<string> {
  const path = join(bin, name);
  await writeFile(path, text, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

const URL_ = "https://api.example.test/v1/machine/heartbeats/create";
const BODY = new TextEncoder().encode('{"sessions":[]}');

/** 署名器で proof を作り、API 側の照合（`verifyDpopRequest`）を通す */
async function verdictOf(signer: Signer, jwk: JWK) {
  const proof = await createDpopProof(
    {
      jwk,
      htm: "POST",
      htu: URL_,
      iat: Math.floor(Date.now() / 1000),
      jti: crypto.randomUUID(),
      accessToken: TOKEN,
      body: BODY,
      requestNonce: "request-nonce-0001",
      nonce: "server-nonce-0001",
    },
    signer,
  );
  return await verifyProof({ proof, token: TOKEN, url: URL_, body: BODY, requestNonce: "request-nonce-0001", jwk });
}

describe("detectKeyStore", () => {
  it("macOS の Apple Silicon でヘルパーをビルドできれば secure_enclave", async () => {
    expect(await detectKeyStore("darwin", probeOf({ arch: "arm64", helperAvailable: true }))).toBe("secure_enclave");
  });

  it("macOS でもヘルパーをビルドできないか Apple Silicon でなければ file", async () => {
    expect(await detectKeyStore("darwin", probeOf({ arch: "arm64", helperAvailable: false }))).toBe("file");
    expect(await detectKeyStore("darwin", probeOf({ arch: "x64", helperAvailable: true }))).toBe("file");
  });

  it("Linux で TPM のデバイスと tpm2 のプロバイダが使えれば tpm", async () => {
    expect(await detectKeyStore("linux", probeOf({ tpmDeviceUsable: true, tpmProviderLoads: true }))).toBe("tpm");
  });

  it("Linux でデバイスかプロバイダのどちらかが欠ければ file", async () => {
    expect(await detectKeyStore("linux", probeOf({ tpmDeviceUsable: true, tpmProviderLoads: false }))).toBe("file");
    expect(await detectKeyStore("linux", probeOf({ tpmDeviceUsable: false, tpmProviderLoads: true }))).toBe("file");
  });

  it("WSL2 は TPM が使えるように見えても file", async () => {
    expect(await detectKeyStore("linux", probeOf({ isWsl: true, tpmDeviceUsable: true, tpmProviderLoads: true }))).toBe("file");
  });
});

describe("createProbe", () => {
  it("環境変数 WSL_DISTRO_NAME があれば WSL2 と見なす", async () => {
    const probe = createProbe({ env: { WSL_DISTRO_NAME: "Ubuntu" }, dir, source: "" });
    expect(await probe.isWsl()).toBe(true);
  });

  it("tpm2 のプロバイダの確認は openssl の終了コードで決める", async () => {
    const ok = await writeExecutable("openssl-ok", "#!/bin/sh\nexit 0\n");
    const ng = await writeExecutable("openssl-ng", "#!/bin/sh\nexit 1\n");
    expect(await createProbe({ env: {}, dir, source: "", deps: { openssl: ok } }).tpmProviderLoads()).toBe(true);
    expect(await createProbe({ env: {}, dir, source: "", deps: { openssl: ng } }).tpmProviderLoads()).toBe(false);
    expect(await createProbe({ env: {}, dir, source: "", deps: { openssl: join(bin, "none") } }).tpmProviderLoads()).toBe(false);
  });
});

describe("file の保管庫", () => {
  it("作ったキーのファイルは 0600 で、公開鍵の JWK に秘密の部分が無い", async () => {
    const jwk = await createDeviceKey("file", dir);
    expect(Object.keys(jwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect((await stat(join(dir, KEY_FILES.file))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("file の署名器で作った proof を verifyDpopRequest が通す", async () => {
    const jwk = await createDeviceKey("file", dir);
    const verdict = await verdictOf(loadSigner("file", dir), jwk);
    expect(verdict.ok).toBe(true);
  });
});

describe("derToRaw", () => {
  const derInt = (bytes: number[]): number[] => [0x02, bytes.length, ...bytes];
  const derSeq = (...parts: number[][]): Uint8Array => {
    const body = parts.flat();
    return Uint8Array.from([0x30, body.length, ...body]);
  };
  const fill = (value: number, length: number): number[] => Array.from({ length }, () => value);

  it("31 バイトの整数は左を 0 で詰めて 32 バイトにする", () => {
    const raw = derToRaw(derSeq(derInt(fill(0x11, 31)), derInt(fill(0x22, 32))));
    expect(raw.length).toBe(64);
    expect(Array.from(raw.subarray(0, 32))).toEqual([0, ...fill(0x11, 31)]);
    expect(Array.from(raw.subarray(32))).toEqual(fill(0x22, 32));
  });

  it("33 バイトの整数（先頭が符号の 0）は 0 を外して 32 バイトにする", () => {
    const raw = derToRaw(derSeq(derInt([0, 0x80, ...fill(0x33, 31)]), derInt([0, 0xff, ...fill(0x44, 31)])));
    expect(Array.from(raw.subarray(0, 32))).toEqual([0x80, ...fill(0x33, 31)]);
    expect(Array.from(raw.subarray(32))).toEqual([0xff, ...fill(0x44, 31)]);
  });

  it("先頭が 0 でない 33 バイトの整数は投げる", () => {
    expect(() => derToRaw(derSeq(derInt(fill(0x01, 33)), derInt(fill(0x02, 32))))).toThrow(/32 バイト/);
  });

  it("形の違う DER は投げる", () => {
    expect(() => derToRaw(new Uint8Array([0x31, 0x00]))).toThrow();
    expect(() => derToRaw(new Uint8Array([0x30]))).toThrow();
    expect(() => derToRaw(derSeq(derInt(fill(1, 32))))).toThrow();
  });
});

describe("tpm の保管庫（偽の openssl）", () => {
  /** プロバイダの指定を外して本物の openssl へ渡し、呼び出しと pkeyutl の標準入力を記録する */
  async function fakeOpenssl(): Promise<{ openssl: string; calls: () => Promise<string[]>; input: () => Promise<Uint8Array> }> {
    const callsFile = join(root, "calls.log");
    const inputFile = join(root, "sign-input.bin");
    const openssl = await writeExecutable(
      "openssl",
      `#!/bin/sh
printf '%s\\n' "$*" >> '${callsFile}'
n=$#
i=0
while [ "$i" -lt "$n" ]; do
  a="$1"; shift; i=$((i+1))
  if [ "$a" = "-provider" ]; then shift; i=$((i+1)); continue; fi
  set -- "$@" "$a"
done
if [ "$1" = "pkeyutl" ]; then
  tee '${inputFile}' | openssl "$@"
  exit $?
fi
exec openssl "$@"
`,
    );
    return {
      openssl,
      calls: async () => (await readFile(callsFile, "utf8")).trim().split("\n"),
      input: async () => new Uint8Array(await readFile(inputFile)),
    };
  }

  it("署名入力の SHA-256 の 32 バイトと -pkeyopt digest:sha256 を渡し、その署名の proof を verifyDpopRequest が通す", async () => {
    const fake = await fakeOpenssl();
    const deps = { openssl: fake.openssl };
    const jwk = await createDeviceKey("tpm", dir, deps);
    expect((await stat(join(dir, KEY_FILES.tpm))).mode & 0o777).toBe(0o600);

    const signer = loadSigner("tpm", dir, deps);
    const data = new TextEncoder().encode("署名入力");
    const signature = await signer(data);
    expect(signature.length).toBe(64);

    const sent = await fake.input();
    const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    expect(sent.length).toBe(32);
    expect(Array.from(sent)).toEqual(Array.from(expected));
    const sign = (await fake.calls()).find((line) => line.startsWith("pkeyutl"));
    expect(sign).toContain("-pkeyopt digest:sha256");
    expect(sign).not.toContain("署名入力");

    const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature as Uint8Array<ArrayBuffer>, data as Uint8Array<ArrayBuffer>)).toBe(true);
    expect((await verdictOf(signer, jwk)).ok).toBe(true);
  });

  it("キーの作成は tpm2 のプロバイダを指定して openssl を呼ぶ", async () => {
    const fake = await fakeOpenssl();
    await createDeviceKey("tpm", dir, { openssl: fake.openssl });
    const calls = await fake.calls();
    expect(calls.some((line) => line.startsWith("genpkey") && line.includes("-provider tpm2"))).toBe(true);
  });

  it("openssl が失敗したら標準エラーの先頭を付けて投げる", async () => {
    const failing = await writeExecutable("openssl-fail", "#!/bin/sh\necho 'tpm is locked' >&2\nexit 1\n");
    await expect(createDeviceKey("tpm", dir, { openssl: failing })).rejects.toThrow(/tpm is locked/);
  });
});

describe("secure_enclave の保管庫（偽の swiftc とヘルパー）", () => {
  const FAKE_HELPER = `#!/usr/bin/env node
const fs = require("node:fs");
const [command, file] = process.argv.slice(2);
const algorithm = { name: "ECDSA", namedCurve: "P-256" };
(async () => {
  if (command === "create") {
    const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    fs.writeFileSync(file, JSON.stringify(jwk), { mode: 0o600 });
    process.stdout.write(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }));
  } else if (command === "sign") {
    const input = fs.readFileSync(0);
    const key = await crypto.subtle.importKey("jwk", JSON.parse(fs.readFileSync(file, "utf8")), algorithm, false, ["sign"]);
    process.stdout.write(Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, input)));
  } else {
    process.exit(2);
  }
})();
`;

  it("buildHelper は swiftc にソースを渡し、できた実行ファイルのパスを返す", async () => {
    const helperTemplate = await writeExecutable("helper-template", FAKE_HELPER);
    const swiftc = await writeExecutable("swiftc", `#!/bin/sh\ncp '${helperTemplate}' "$3"\n`);
    const path = await buildHelper(dir, "// swift のソース", { swiftc });
    expect(path).toBe(join(dir, "se-helper"));
    expect(await readFile(join(dir, "se-helper.swift"), "utf8")).toBe("// swift のソース");
  });

  it("buildHelper は swiftc が無いか失敗したら null", async () => {
    expect(await buildHelper(dir, "x", { swiftc: join(bin, "none") })).toBeNull();
    const failing = await writeExecutable("swiftc-fail", "#!/bin/sh\nexit 1\n");
    expect(await buildHelper(dir, "x", { swiftc: failing })).toBeNull();
  });

  it("ヘルパーが作ったキーの署名器で作った proof を verifyDpopRequest が通す", async () => {
    const helperTemplate = await writeExecutable("helper-template", FAKE_HELPER);
    const swiftc = await writeExecutable("swiftc", `#!/bin/sh\ncp '${helperTemplate}' "$3"\n`);
    await buildHelper(dir, "x", { swiftc });
    const jwk = await createDeviceKey("secure_enclave", dir);
    expect((await stat(join(dir, KEY_FILES.secure_enclave))).mode & 0o777).toBe(0o600);
    expect((await verdictOf(loadSigner("secure_enclave", dir), jwk)).ok).toBe(true);
  });

  it("ヘルパーが 64 バイトでない署名を返したら投げる", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "se-helper"), "#!/bin/sh\nprintf short\n", { mode: 0o755 });
    await expect(loadSigner("secure_enclave", dir)(new Uint8Array([1]))).rejects.toThrow(/64 バイト/);
  });

  it("ヘルパーが署名に失敗したら、保管庫と標準エラーの先頭を持つ SigningError にし、標準出力とキーのパスは入れない（#1129）", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "se-helper"), "#!/bin/sh\nprintf 'key-material'\necho 'CryptoTokenKit Code=-3 AKSError=-536362989' >&2\nexit 1\n", { mode: 0o755 });
    const failed = await loadSigner("secure_enclave", dir)(new Uint8Array([1])).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(SigningError);
    const signing = failed as SigningError;
    expect(signing.keyStorage).toBe("secure_enclave");
    expect(signing.detail).toBe("終了コード 1: CryptoTokenKit Code=-3 AKSError=-536362989");
    expect(signing.message).not.toContain("key-material");
    expect(signing.message).not.toContain(dir);
  });

  it("キーのファイルを読めなければ、失敗の種類だけを持つ SigningError にする（#1129）", async () => {
    const failed = await loadSigner("file", join(dir, "missing"))(new Uint8Array([1])).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(SigningError);
    expect((failed as SigningError).detail).toBe("ENOENT");
  });
});

describe("main の init", () => {
  it("--force は --new-key と一緒でなければ終了コード 2", async () => {
    const { main } = await import("../src/main.ts");
    const fake = fakeIo({ home: root });
    expect(await main(["init", "--force"], {}, { io: fake.io, uid: 1000 })).toBe(2);
    expect(fake.err.join("\n")).toContain("--new-key");
  });

  it.each([["init"], ["setup", "--api", "https://api.example.com", "--code", "x"]])("--key-storage は file だけを受け、ほかは終了コード 2（%s。#1129）", async (...command) => {
    const { main } = await import("../src/main.ts");
    const fake = fakeIo({ home: root });
    expect(await main([...command, "--key-storage", "tpm"], {}, { io: fake.io, uid: 1000 })).toBe(2);
    expect(fake.err.join("\n")).toContain("--key-storage に指定できるのは file だけです");
  });

  it("init --key-storage file は、保管庫を調べずに端末キーをファイルに置く（#1129）", async () => {
    let probed = false;
    const probe: KeyStoreProbe = { arch: "arm64", isWsl: async () => false, tpmDeviceUsable: async () => true, tpmProviderLoads: async () => true, helperAvailable: async () => ((probed = true), true) };
    const fake = fakeIo({ home: root, platform: "darwin" });
    expect(await initCommand(dir, { newKey: false, force: false, keyStorage: "file" }, fake.io, { probe })).toBe(0);
    expect(probed).toBe(false);
    expect((await readState(dir))!.key_storage).toBe("file");
    expect(fake.out.join("\n")).toContain("指定により、端末キーをファイルに置きます");
  });

  it("root で動いていれば init を止める", async () => {
    const { main } = await import("../src/main.ts");
    const fake = fakeIo({ home: root });
    expect(await main(["init"], {}, { io: fake.io, uid: 0 })).toBe(2);
  });
});

describe("initCommand", () => {
  const fileProbe = probeOf({ isWsl: true });

  async function init(opts: { newKey?: boolean; force?: boolean; answers?: string[]; platform?: NodeJS.Platform; probe?: KeyStoreProbe } = {}) {
    const fake = fakeIo({ home: root, platform: opts.platform ?? "linux", answers: opts.answers ?? [], interactive: true });
    const code = await initCommand(dir, { newKey: opts.newKey === true, force: opts.force === true }, fake.io, {
      probe: opts.probe ?? fileProbe,
      helperSource: "// swift",
    });
    return { code, ...fake };
  }

  /** 登録を終えたマシンの状態を `state.json` に重ねる */
  async function setRegistered(over: Record<string, unknown>): Promise<void> {
    const state = await readState(dir);
    await writeState(dir, { ...state!, api: "https://api.example.test", machine_id: MACHINE_ID, token: TOKEN, ...over });
  }

  it("端末キーを作り、保管庫とフィンガープリントを状態に書いて表示する", async () => {
    const result = await init();
    expect(result.code).toBe(0);
    const state = (await readState(dir))!;
    expect(state.key_storage).toBe("file");
    expect(state.key_jwk).toBeDefined();
    expect(state.key_jwk).not.toHaveProperty("d");
    expect(result.out.join("\n")).toContain(state.key_fingerprint!);
    expect(result.out.join("\n")).toContain(join(dir, KEY_FILES.file));
    expect((await stat(join(dir, "state.json"))).mode & 0o777).toBe(0o600);
  });

  it("--new-key で作り直しても、会話のタイトルを作らない設定は残る", async () => {
    await init();
    await setRegistered({ machine_state: "deleted", session_titles: false });
    expect((await init({ newKey: true })).code).toBe(0);
    expect((await readState(dir))?.session_titles).toBe(false);
  });

  it("--new-key を付けない 2 回目の init は終了コード 1 で、キーを変えない", async () => {
    await init();
    const before = await readFile(join(dir, KEY_FILES.file), "utf8");
    const second = await init();
    expect(second.code).toBe(1);
    expect(second.err.join("\n")).toContain("すでにキーがあります");
    expect(await readFile(join(dir, KEY_FILES.file), "utf8")).toBe(before);
  });

  it.each([
    ["deleted", { machine_state: "deleted" }],
    ["suspended", { machine_state: "suspended" }],
    ["登録の token が無い", { token: undefined, machine_state: undefined }],
  ])("最後に受けた状態が %s なら --new-key で作り直し、前の登録を外す", async (_name, over) => {
    await init();
    const first = (await readState(dir))!.key_fingerprint;
    await setRegistered(over);
    const again = await init({ newKey: true });
    expect(again.code).toBe(0);
    const state = (await readState(dir))!;
    expect(state.key_fingerprint).not.toBe(first);
    expect(state.token).toBeUndefined();
    expect(state.machine_state).toBeUndefined();
    expect(state.api).toBe("https://api.example.test");
  });

  it.each([
    ["登録待ち", "pending"],
    ["online", "online"],
  ])("%s の --new-key は終了コード 1 で、キーのファイルと state.json を変えない", async (_name, machineState) => {
    await init();
    await setRegistered({ machine_state: machineState });
    const keyBefore = await readFile(join(dir, KEY_FILES.file), "utf8");
    const stateBefore = await readFile(join(dir, "state.json"), "utf8");
    const again = await init({ newKey: true });
    expect(again.code).toBe(1);
    expect(again.err.join("\n")).toContain(MACHINE_ID);
    expect(again.err.join("\n")).toContain("--new-key --force");
    expect(await readFile(join(dir, KEY_FILES.file), "utf8")).toBe(keyBefore);
    expect(await readFile(join(dir, "state.json"), "utf8")).toBe(stateBefore);
  });

  it("token が無くても online と知っているマシンの --new-key は終了コード 1 で、キーを消さない", async () => {
    await init();
    await setRegistered({ token: undefined, machine_state: "online" });
    const keyBefore = await readFile(join(dir, KEY_FILES.file), "utf8");
    const again = await init({ newKey: true });
    expect(again.code).toBe(1);
    expect(again.err.join("\n")).toContain("--new-key --force");
    expect(await readFile(join(dir, KEY_FILES.file), "utf8")).toBe(keyBefore);
  });

  it.each([
    ["state.json が無い", null],
    ["state.json が読めない形", "{not json"],
  ])("%s ときでも、キーのファイルが残っていれば init は終了コード 1 で上書きしない", async (_name, content) => {
    await init();
    const keyBefore = await readFile(join(dir, KEY_FILES.file), "utf8");
    if (content === null) await rm(join(dir, "state.json"));
    else await writeFile(join(dir, "state.json"), content);
    for (const newKey of [false, true]) {
      const again = await init({ newKey });
      expect(again.code).toBe(1);
      expect(again.err.join("\n")).toContain(join(dir, KEY_FILES.file));
      expect(await readFile(join(dir, KEY_FILES.file), "utf8")).toBe(keyBefore);
    }
  });

  it("--new-key --force は表示したマシンの ID を打ち込んだときだけ作り直し、記録を残す", async () => {
    await init();
    await setRegistered({ machine_state: "online" });
    const first = (await readState(dir))!.key_fingerprint;
    const again = await init({ newKey: true, force: true, answers: [MACHINE_ID] });
    expect(again.code).toBe(0);
    expect(again.out.join("\n")).toContain(MACHINE_ID);
    expect((await readState(dir))!.key_fingerprint).not.toBe(first);
    const log = (await readFile(join(dir, "rekey.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ machine_id: MACHINE_ID, forced: true });
  });

  it.each([["違う ID", "mch_0190a0b0-0000-7000-8000-0000000000ff"], ["空の入力", ""]])(
    "--new-key --force でも %s ではキーを消さない",
    async (_name, answer) => {
      await init();
      await setRegistered({ machine_state: "online" });
      const keyBefore = await readFile(join(dir, KEY_FILES.file), "utf8");
      const again = await init({ newKey: true, force: true, answers: [answer] });
      expect(again.code).toBe(1);
      expect(again.err.join("\n")).toContain("一致しない");
      expect(await readFile(join(dir, KEY_FILES.file), "utf8")).toBe(keyBefore);
      await expect(readFile(join(dir, "rekey.log"), "utf8")).rejects.toThrow();
    },
  );

  it("偽のヘルパーが失敗したら file に替わり、理由を出す", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "se-helper"), "#!/bin/sh\necho 'boom: no secure enclave' >&2\nexit 1\n", { mode: 0o755 });
    const result = await init({ platform: "darwin", probe: probeOf({ arch: "arm64", helperAvailable: true }) });
    expect(result.code).toBe(0);
    expect((await readState(dir))!.key_storage).toBe("file");
    const text = result.out.join("\n");
    expect(text).toContain("secure_enclave でキーを作成できませんでした");
    expect(text).toContain("boom: no secure enclave");
  });

  it("macOS で Secure Enclave を使えないと、理由を出して file に置く", async () => {
    const result = await init({ platform: "darwin", probe: probeOf({ arch: "arm64", helperAvailable: false }) });
    expect(result.code).toBe(0);
    expect((await readState(dir))!.key_storage).toBe("file");
    expect(result.out.join("\n")).toContain("Secure Enclave を使えない");
  });
});
