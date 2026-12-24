import { access, appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createClock } from "@nd-factory/core/clock";
import { calculateJwkThumbprint, type JWK } from "jose";
import {
  createDeviceKey,
  createProbe,
  detectKeyStore,
  helperSource,
  KEY_FILES,
  type KeyDeps,
  type KeyStoreKind,
  type KeyStoreProbe,
} from "./keystore.ts";
import type { Io } from "./io.ts";
import { RECEIVING_KEY_FILE } from "./receiving-keys.ts";
import { readState, writeState, type RuntimeState } from "./state.ts";

// `init`: 端末キーを OS の鍵の保管庫に作る。キーの作り直しは machine-security.md の決定 163 の条件に従う

export type KeysDeps = KeyDeps & {
  /** 保管庫の検出の材料（テストが差し替える）。既定は本物 */
  probe?: KeyStoreProbe;
  /** Swift のヘルパーのソース（テストが差し替える） */
  helperSource?: string;
};

export type InitOptions = {
  newKey: boolean;
  force: boolean;
  /** 端末キーをファイルに置く（画面ログインの無い常駐で使うとき。#1129）。省くと OS の鍵の保管庫を選ぶ */
  keyStorage?: "file";
};

const REKEY_LOG = "rekey.log";

/** 登録の token（`ndfm_<利用者>.<マシン>.<秘密>`）の真ん中の、マシンの ID の部分 */
export function machineIdOf(state: RuntimeState): string | undefined {
  if (state.machine_id !== undefined) return state.machine_id;
  const middle = state.token?.split(".")[1];
  return middle === undefined || middle === "" ? undefined : middle;
}

export async function initCommand(dir: string, opts: InitOptions, io: Io, deps: KeysDeps = {}): Promise<number> {
  const state = await readState(dir);
  const existing = state?.key_jwk !== undefined && state.key_storage !== undefined ? state : null;

  if (existing === null) {
    // state.json が無い・読めない形でも、キーのファイルは残り得る。初回と扱って上書きすると元の秘密鍵を戻せないので止める
    const leftovers = await existingKeyFiles(dir);
    if (leftovers.length > 0) {
      io.err(`状態ファイルが無いか読めませんが、端末キーのファイルが残っています: ${leftovers.join("、")}`);
      io.err(
        "キーを上書きしないので止めます。state.json を戻してください。" +
          "このキーの登録をフロントで解除したうえで再作成するときは、上のファイルを別の場所へ移動してから init を実行してください",
      );
      return 1;
    }
  }

  let rekeyedWithForce: string | null = null;
  if (existing !== null) {
    if (!opts.newKey) {
      io.err("すでにキーがあります。端末キーのフィンガープリント: " + (existing.key_fingerprint ?? "（不明）"));
      io.err("再作成するときは --new-key を付けてください（再作成できる条件は運用の文書にあります）");
      return 1;
    }
    // 作り直せるのは、最後に受けた状態が deleted か suspended のときと、まだ登録していない（token も最後に受けた状態も無い）ときだけ。
    // token が無くても、登録待ちか online と知っているマシンは作り直さない。
    // 作り直すと、以後の要求が登録と違うキーの proof になり、サーバーに拒まれ続けるため
    const rekeyable =
      existing.machine_state === "deleted" ||
      existing.machine_state === "suspended" ||
      (existing.token === undefined && existing.machine_state === undefined);
    if (!rekeyable) {
      const knownId = machineIdOf(existing);
      const machineId = knownId ?? "（不明）";
      if (!opts.force) {
        io.err(
          `このPC（${machineId}）は登録待ちか使用中です。先にフロントで登録を解除してください。` +
            "それでも再作成するときは --new-key --force を実行してください",
        );
        return 1;
      }
      if (knownId === undefined) {
        io.err("PC の ID が分からないので、確認つきの再作成ができません。先にフロントで登録を解除してください");
        return 1;
      }
      io.out(`再作成する PC の ID: ${machineId}`);
      const answer = (await io.ask("再作成するには、このPCの ID をそのまま入力してください: ")).trim();
      if (answer === "" || answer !== machineId) {
        io.err("PC の ID が一致しないので、キーを再作成しません");
        return 1;
      }
      rekeyedWithForce = machineId;
    }
  }

  const detected = opts.keyStorage ?? (await detectKeyStore(io.platform, deps.probe ?? createProbe({ env: io.env, dir, source: deps.helperSource ?? (await helperSource()), deps })));
  if (opts.keyStorage === "file") {
    io.out("指定により、端末キーをファイルに置きます（画面ログインの無い常駐でも署名できます）");
  } else if (detected === "file" && io.platform === "darwin") {
    io.out("Secure Enclave を使えないので、端末キーをファイルに置きます（Xcode のコマンドラインツールと Apple Silicon が必要です）");
  } else if (detected === "file" && io.platform === "linux") {
    io.out("TPM を使えないので、端末キーをファイルに置きます");
  }

  let store: KeyStoreKind = detected;
  let jwk: JWK;
  try {
    jwk = await createDeviceKey(store, dir, deps);
  } catch (error) {
    if (store === "file") throw error;
    io.out(`${store} でキーを作成できませんでした（${error instanceof Error ? error.message : String(error)}）。端末キーをファイルに置きます`);
    store = "file";
    jwk = await createDeviceKey(store, dir, deps);
  }
  const fingerprint = await calculateJwkThumbprint(jwk, "sha256");

  // 作り直したときは、前のキーの登録（マシン・token・サーバーの値）をすべて外す。登録し直す
  const next: RuntimeState = {
    ...(state?.extra_config_dirs === undefined ? {} : { extra_config_dirs: state.extra_config_dirs }),
    ...(state?.api === undefined ? {} : { api: state.api }),
    key_storage: store,
    key_jwk: jwk as Record<string, unknown>,
    key_fingerprint: fingerprint,
  };
  await writeState(dir, next);
  for (const kind of Object.keys(KEY_FILES) as KeyStoreKind[]) {
    if (kind !== store) await rm(join(dir, KEY_FILES[kind]), { force: true });
  }
  // 受け取りキーの公開鍵は、前の端末キーと前のマシンの ID で署名してある。次の登録で作り直す
  await rm(join(dir, RECEIVING_KEY_FILE), { force: true });
  if (rekeyedWithForce !== null) {
    await appendFile(
      join(dir, REKEY_LOG),
      JSON.stringify({ at: createClock().iso(), machine_id: rekeyedWithForce, forced: true }) + "\n",
      { mode: 0o600 },
    );
  }

  io.out(`端末キーを作成しました。保管庫: ${store}`);
  io.out(`保存先: ${join(dir, KEY_FILES[store])}`);
  io.out(`フィンガープリント: ${fingerprint}`);
  io.out("次に、フロントで PC を登録して登録トークンを取得し、register を実行してください");
  return 0;
}

/** 状態ディレクトリに残っている端末キーのファイル（保管庫ごと）のパス */
async function existingKeyFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const kind of Object.keys(KEY_FILES) as KeyStoreKind[]) {
    const path = join(dir, KEY_FILES[kind]);
    try {
      await access(path);
      found.push(path);
    } catch {
      // 無い
    }
  }
  return found;
}
