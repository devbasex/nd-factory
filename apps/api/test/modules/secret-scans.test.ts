import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { describe, expect, it } from "vitest";
import { hasSecretScans, secretScansList, secretScansUpdate } from "../../src/modules/local/secret-scans.ts";
import { bodyOf, heartbeatBody, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, MCH, MEMBER, OWNER, refusal, uuid, world } from "./world.ts";

// PC の認証情報の候補を探す依頼と、マシンとの受け渡し（docs/nd-factory/secret-transfer.md の「操作と行」「守ること」）

const NOT_FOUND = refusal(404, "not_found");
const CANDIDATES = [
  candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" }),
  candidateOf({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh" }),
];

const setup = () => {
  const logs: string[] = [];
  const w = world({ logSink: (line) => logs.push(line) });
  const create = (principal = human(OWNER), machineId: string = MCH) => w.call(principal, "secret_scans.create", { machine_id: machineId });
  const list = (principal = human(OWNER)) => w.read(principal, "secret_scans.list", { machine_id: MCH });
  const handed = async () => (await secretScansList(w.db, MCH, w.now.ms)).scans;
  const answer = (scanId: string, candidates = CANDIDATES) => secretScansUpdate(w.db, MCH, { scans: [{ scan_id: scanId as `scn_${string}`, candidates }] }, w.now.ms);
  const audits = () => JSON.stringify(w.table.rows("audit" as never));
  return { ...w, logs, create, list, handed, answer, audits };
};

describe("探す依頼と探した結果", () => {
  it("依頼する → マシンが依頼を受け取り候補を返す → フロントが名前・種類・場所・推す扱いを読む", async () => {
    const at = setup();
    const created = await at.create();
    expect(created).toMatchObject({ ok: true, item: { machine_id: MCH, state: "requested", candidates: [], scanned_at: null } });
    const scanId = created.item["scan_id"] as string;
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(true);
    expect(await at.handed()).toEqual([{ scan_id: scanId }]);

    expect(await at.answer(scanId)).toEqual(["recorded"]);
    const listed = await at.list();
    expect(listed.items).toEqual([expect.objectContaining({ scan_id: scanId, state: "scanned", candidates: CANDIDATES })]);
    const [token, ssh] = listed.items[0]!["candidates"] as Record<string, unknown>[];
    expect(token).toMatchObject({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", advice: "copy", selected: true });
    // SSH の秘密鍵は、はじめは選ばない（T5）
    expect(ssh).toMatchObject({ advice: "copy", reason: "ssh_key", selected: false });
    // 返し終えた依頼は、もう渡さない
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.handed()).toEqual([]);
  });

  it("まだ候補を返していない依頼があれば、押し直しても新しく作らずにそれを返す。返した後は新しく探せる", async () => {
    const at = setup();
    const first = await at.create();
    const again = await at.create();
    expect(again.item["scan_id"]).toBe(first.item["scan_id"]);
    expect(await at.handed()).toHaveLength(1);
    await at.answer(first.item["scan_id"] as string);
    const next = await at.create();
    expect(next.item["scan_id"]).not.toBe(first.item["scan_id"]);
    expect((await at.list()).items.map((item) => item["scan_id"])).toEqual([next.item["scan_id"], first.item["scan_id"]]);
  });

  it("1 日を過ぎた依頼はマシンへ渡さず、フロントにも出さず、候補を返しても closed になる", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    at.now.ms += 24 * 60 * 60_000;
    expect(await at.handed()).toEqual([]);
    expect(await hasSecretScans(at.db, MCH, at.now.ms)).toBe(false);
    expect((await at.list()).items).toEqual([]);
    expect(await at.answer(scanId)).toEqual(["closed"]);
  });

  it("無い依頼と、2 回目の候補は closed で返し、前の候補を書き換えない", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    expect(await at.answer(`scn_${uuid(0x99)}`)).toEqual(["closed"]);
    expect(await at.answer(scanId)).toEqual(["recorded"]);
    expect(await at.answer(scanId, [])).toEqual(["closed"]);
    expect((await at.list()).items[0]!["candidates"]).toEqual(CANDIDATES);
  });
});

describe("本人だけ（T3・Value 9）", () => {
  it("ほかの人は依頼も読み出しも 404。持ち主の委任は読み出しが 404 で、依頼は人に限る操作として断られる", async () => {
    const at = setup();
    await at.create();
    expect(await at.create(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(delegation(OWNER))).toEqual(NOT_FOUND);
    expect(await at.create(delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.handed()).toHaveLength(1);
  });
});

describe("値と名前を残さない（T1）", () => {
  it("操作の記録とログに、候補の名前と場所を書かない", async () => {
    const at = setup();
    const scanId = (await at.create()).item["scan_id"] as string;
    await at.answer(scanId);
    await at.list();
    const written = JSON.stringify([at.audits(), at.logs]);
    for (const text of ["ACME_API_TOKEN", "~/.zshrc", "id_ed25519"]) expect(written).not.toContain(text);
  });
});

describe("HTTP の経路", () => {
  it("マシンが依頼を読み、候補を返す。形の違う候補（値の欄を持つもの）は 400 で断る", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    expect(first.statusCode).toBe(200);
    const token = bodyOf(first)["token"] as string;
    const listed = await send(e, { path: "/v1/machine/secret_scans/list", body: {}, token, nonce: serverNonceOf(first) });
    expect([listed.statusCode, bodyOf(listed)["scans"]]).toEqual([200, []]);
    const updated = await send(e, { path: "/v1/machine/secret_scans/update", body: { scans: [{ scan_id: `scn_${uuid(1)}`, candidates: CANDIDATES }] }, token, nonce: serverNonceOf(listed) });
    expect([updated.statusCode, bodyOf(updated)["results"]]).toEqual([200, ["closed"]]);
    const withValue = { scan_id: `scn_${uuid(1)}`, candidates: [{ ...CANDIDATES[0], value: "example-secret-value" }] };
    const invalid = await send(e, { path: "/v1/machine/secret_scans/update", body: { scans: [withValue] }, token, nonce: serverNonceOf(updated) });
    expect(invalid.statusCode).toBe(400);
  });
});
