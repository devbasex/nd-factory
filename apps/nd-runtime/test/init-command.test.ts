import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { initCommand, type InitOptions } from "../src/keys.ts";
import { KEY_FILES } from "../src/keystore.ts";
import { RECEIVING_KEY_FILE } from "../src/receiving-keys.ts";
import { readState, writeState } from "../src/state.ts";
import { fakeIo, MACHINE_ID, TOKEN } from "./support.ts";

// 現状固定（#3300）。initCommand を段ごとに分ける前の振る舞い。保管庫はどれもファイル

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-init-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const no = async () => false;

async function init({ answers = [], ...opts }: Partial<InitOptions> & { answers?: string[] } = {}) {
  const fake = fakeIo({ home: dir, platform: "linux", answers, interactive: true });
  const probe = { arch: "arm64", isWsl: async () => true, tpmDeviceUsable: no, tpmProviderLoads: no, helperAvailable: no };
  return { code: await initCommand(dir, { newKey: false, force: false, ...opts }, fake.io, { probe }), ...fake };
}

const setRegistered = async (over: Record<string, unknown>) => await writeState(dir, { ...(await readState(dir))!, api: "https://api.example.test", machine_id: MACHINE_ID, token: TOKEN, ...over });

it("PC の ID が分からない使用中のキーは、--force でも作り直さず、ID を尋ねない", async () => {
  await init();
  await setRegistered({ machine_id: undefined, token: undefined, machine_state: "online" });
  const stateBefore = await readFile(join(dir, "state.json"), "utf8");
  const again = await init({ newKey: true, force: true, answers: [MACHINE_ID] });
  expect(again.code).toBe(1);
  expect(again.err).toEqual(["PC の ID が分からないので、確認つきの再作成ができません。先にフロントで登録を解除してください"]);
  expect(again.out).toEqual([]);
  expect(await readFile(join(dir, "state.json"), "utf8")).toBe(stateBefore);
});

it("作り直しは、設定のディレクトリと API を引き継ぎ、ほかの保管庫のキーと受け取りキーのファイルを消す。--force の要らない作り直しは記録を残さない", async () => {
  await init();
  await setRegistered({ machine_state: "deleted", extra_config_dirs: ["/home/acme/.claude-b"] });
  for (const name of [KEY_FILES.tpm, KEY_FILES.secure_enclave, RECEIVING_KEY_FILE]) await writeFile(join(dir, name), "old");
  expect((await init({ newKey: true, force: true })).code).toBe(0);
  const state = (await readState(dir))!;
  expect(Object.keys(state).sort()).toEqual(["api", "extra_config_dirs", "key_fingerprint", "key_jwk", "key_storage"]);
  expect(state.extra_config_dirs).toEqual(["/home/acme/.claude-b"]);
  expect((await readdir(dir)).sort()).toEqual([KEY_FILES.file, "state.json"].sort());
});

it("Linux で TPM を使えないと、理由・保管庫・保存先・フィンガープリント・次にすることの順に出す", async () => {
  const result = await init();
  expect(result.out).toEqual([
    "TPM を使えないので、端末キーをファイルに置きます",
    "端末キーを作成しました。保管庫: file",
    `保存先: ${join(dir, KEY_FILES.file)}`,
    `フィンガープリント: ${(await readState(dir))!.key_fingerprint!}`,
    "次に、フロントで PC を登録して登録トークンを取得し、register を実行してください",
  ]);
});
