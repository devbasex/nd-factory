import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signReceivingKey, verifyReceivingKey } from "@nd-factory/core/receiving-key";
import { Decrypter, Encrypter } from "age-encryption";
import { calculateJwkThumbprint } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand } from "../src/keys.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { ensureReceivingKey, RECEIVING_KEY_FILE, verifyPeers } from "../src/receiving-keys.ts";
import { updateState } from "../src/state.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { MACHINE_ID } from "./support.ts";

// 受け取りキー（docs/nd-factory/detail/machine-security.md の「受け取りキー」）

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ server: { interval: 60 } });
});
afterEach(async () => {
  await h.cleanup();
});

const keyPath = (): string => join(h.dir, RECEIVING_KEY_FILE);
const turn = (on: boolean): void => {
  h.server.featureFlags = [{ name: "session_move", on }];
};
const beats = async (count: number): Promise<void> => {
  const from = h.server.heartbeats.length;
  await h.runUntil(() => h.server.heartbeats.length >= from + count);
};

describe("鍵の組", () => {
  it("初めに 1 つだけ作って本人だけが読めるファイルに置き、次からは同じ公開鍵を返す。その公開鍵を宛先にした暗号文を、置いた秘密鍵で開ける", async () => {
    const publicKey = await ensureReceivingKey(h.dir);
    expect((await stat(keyPath())).mode & 0o777).toBe(0o600);
    expect(await ensureReceivingKey(h.dir)).toBe(publicKey);

    const sealing = new Encrypter();
    sealing.addRecipient(publicKey);
    const opening = new Decrypter();
    opening.addIdentity((await readFile(keyPath(), "utf8")).trim());
    expect(await opening.decrypt(await sealing.encrypt("見本"), "text")).toBe("見本");
  });

  it("ファイルの中身が鍵でなければ、作り直す", async () => {
    await writeFile(keyPath(), "壊れた値");
    const publicKey = await ensureReceivingKey(h.dir);
    expect(await ensureReceivingKey(h.dir)).toBe(publicKey);
  });

  it("端末キーを作り直すと、受け取りキーも消す", async () => {
    await ensureReceivingKey(h.dir);
    await updateState(h.dir, (state) => ({ ...state, machine_state: "deleted" }));
    expect(await initCommand(h.dir, { newKey: true, force: false, keyStorage: "file" }, h.io.io)).toBe(0);
    expect(await readdir(h.dir)).not.toContain(RECEIVING_KEY_FILE);
  });
});

describe("runCommand: 公開鍵の登録", () => {
  it("フィーチャートグル session_move が Off の間は、鍵を作らず、登録もしない", async () => {
    h.start();
    await beats(2);
    turn(false);
    await beats(2);
    expect(h.server.paths.filter((path) => path.includes("receiving_keys"))).toEqual([]);
    expect(await readdir(h.dir)).not.toContain(RECEIVING_KEY_FILE);
  });

  it("On なら、端末キーで署名した公開鍵を起動ごとに 1 回だけ登録する。秘密鍵は、要求にもログにも出ない", async () => {
    turn(true);
    h.start();
    await h.runUntil(() => h.server.receivingKeys.length > 0);
    await beats(2);
    expect(h.server.receivingKeys).toHaveLength(1);
    const machine = { machineId: MACHINE_ID, fingerprint: await calculateJwkThumbprint(h.jwk, "sha256") };
    expect(await verifyReceivingKey(h.server.receivingKeys[0]!, machine)).toBe(await ensureReceivingKey(h.dir));
    const secret = (await readFile(keyPath(), "utf8")).trim();
    expect(JSON.stringify([h.io.err, h.io.out, h.server.http.requests.map((request) => request.body.toString("utf8"))])).not.toContain(secret);
  });

  const sent = (): number => h.server.paths.filter((path) => path.endsWith("/receiving_keys/create")).length;

  it("届かなければ送り直す", async () => {
    turn(true);
    h.server.unavailable.add("receiving_keys/create");
    h.start();
    await h.runUntil(() => sent() > 1);
    h.server.unavailable.clear();
    await h.runUntil(() => h.server.receivingKeys.length > 0);
  });

  it("断られたら、フィーチャートグルを入れ直すまで送らない", async () => {
    turn(true);
    h.server.fixed.set("receiving_keys/create", { status: 404, body: { type: "about:blank", status: 404, reason: "feature_disabled" } });
    h.start();
    await h.runUntil(() => sent() > 0);
    await beats(2);
    expect(sent()).toBe(1);
    h.server.fixed.clear();
    turn(false);
    await beats(1);
    turn(true);
    await h.runUntil(() => h.server.receivingKeys.length > 0);
  });

  it("鍵のファイルを読めなくても、ハートビートは送り続け、読めるようになったら登録する", async () => {
    await mkdir(keyPath());
    turn(true);
    h.start();
    await h.runUntil(() => JSON.stringify(h.io.err).includes("receiving_key_EISDIR"));
    await beats(2);
    expect(h.server.receivingKeys).toEqual([]);
    await rm(keyPath(), { recursive: true });
    await h.runUntil(() => h.server.receivingKeys.length > 0);
  });
});

describe("verifyPeers", () => {
  it("その PC の端末キーの署名が合う公開鍵だけを宛先に使い、合わない PC を分けて返す", async () => {
    const publicKey = await ensureReceivingKey(h.dir);
    const fingerprint = await calculateJwkThumbprint(h.jwk, "sha256");
    const other = join(h.root, "other");
    const stranger = await createDeviceKey("file", other);
    const good = await signReceivingKey({ machineId: "mch_a", publicKey }, h.jwk, loadSigner("file", h.dir));
    const swapped = await signReceivingKey({ machineId: "mch_b", publicKey }, stranger, loadSigner("file", other));
    expect(
      await verifyPeers([
        { machine_id: "mch_a", fingerprint, signed_key: good },
        { machine_id: "mch_b", fingerprint, signed_key: swapped },
        { machine_id: "mch_c", fingerprint, signed_key: good },
      ]),
    ).toEqual({ trusted: [{ machine_id: "mch_a", public_key: publicKey }], rejected: ["mch_b", "mch_c"] });
  });
});
