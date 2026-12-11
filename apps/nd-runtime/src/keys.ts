import { appendFile, rm } from "node:fs/promises";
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
import { readState, writeState, type RuntimeState } from "./state.ts";

// `init`: 端末キーを OS の鍵の保管庫に作る。キーの作り直しは machine.md の決定 163 の条件に従う

export type KeysDeps = KeyDeps & {
  /** 保管庫の検出の材料（テストが差し替える）。既定は本物 */
  probe?: KeyStoreProbe;
  /** Swift のヘルパーのソース（テストが差し替える） */
  helperSource?: string;
};

export type InitOptions = { newKey: boolean; force: boolean };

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

  let rekeyedWithForce: string | null = null;
  if (existing !== null) {
    if (!opts.newKey) {
      io.err("すでにキーがあります。端末キーのフィンガープリント: " + (existing.key_fingerprint ?? "（不明）"));
      io.err("作り直すときは --new-key を付けてください（作り直せる条件は運用の文書にあります）");
      return 1;
    }
    // 作り直せるのは、最後に受けた状態が deleted か suspended のとき（登録の token が無いときを含む）だけ。
    // 作り直すと、以後の要求が登録と違うキーの proof になり、サーバーに拒まれ続けるため
    const rekeyable =
      existing.machine_state === "deleted" || existing.machine_state === "suspended" || existing.token === undefined;
    if (!rekeyable) {
      const machineId = machineIdOf(existing) ?? "（不明）";
      if (!opts.force) {
        io.err(
          `このマシン（${machineId}）は登録待ちか使用中です。先に画面で登録を解除してください。` +
            "それでも作り直すときは --new-key --force を打ってください",
        );
        return 1;
      }
      io.out(`作り直すマシンの ID: ${machineId}`);
      const answer = (await io.ask("作り直すには、このマシンの ID をそのまま打ち込んでください: ")).trim();
      if (answer === "" || answer !== machineId) {
        io.err("マシンの ID が一致しないので、キーを作り直しません");
        return 1;
      }
      rekeyedWithForce = machineId;
    }
  }

  const probe =
    deps.probe ?? createProbe({ env: io.env, dir, source: deps.helperSource ?? (await helperSource()), deps });
  const detected = await detectKeyStore(io.platform, probe);
  if (detected === "file" && io.platform === "darwin") {
    io.out("Secure Enclave を使えないので、端末キーをファイルに置きます（Xcode のコマンドラインツールと Apple Silicon が要ります）");
  } else if (detected === "file" && io.platform === "linux") {
    io.out("TPM を使えないので、端末キーをファイルに置きます");
  }

  let store: KeyStoreKind = detected;
  let jwk: JWK;
  try {
    jwk = await createDeviceKey(store, dir, deps);
  } catch (error) {
    if (store === "file") throw error;
    io.out(`${store} でキーを作れませんでした（${error instanceof Error ? error.message : String(error)}）。端末キーをファイルに置きます`);
    store = "file";
    jwk = await createDeviceKey(store, dir, deps);
  }
  const fingerprint = await calculateJwkThumbprint(jwk, "sha256");

  // 作り直したときは、前のキーの登録（マシン・token・サーバーの値）をすべて外す。登録し直す
  const next: RuntimeState = {
    extra_config_dirs: state?.extra_config_dirs ?? [],
    ...(state?.api === undefined ? {} : { api: state.api }),
    key_storage: store,
    key_jwk: jwk as Record<string, unknown>,
    key_fingerprint: fingerprint,
  };
  await writeState(dir, next);
  for (const kind of Object.keys(KEY_FILES) as KeyStoreKind[]) {
    if (kind !== store) await rm(join(dir, KEY_FILES[kind]), { force: true });
  }
  if (rekeyedWithForce !== null) {
    await appendFile(
      join(dir, REKEY_LOG),
      JSON.stringify({ at: createClock().iso(), machine_id: rekeyedWithForce, forced: true }) + "\n",
      { mode: 0o600 },
    );
  }

  io.out(`端末キーを作りました。保管庫: ${store}`);
  io.out(`保存先: ${join(dir, KEY_FILES[store])}`);
  io.out(`フィンガープリント: ${fingerprint}`);
  io.out("次に、画面でマシンを登録して登録の token を取り、register を打ってください");
  return 0;
}
