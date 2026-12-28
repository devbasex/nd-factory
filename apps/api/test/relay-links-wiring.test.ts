import { DeleteCommand, type DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, machineCodec } from "@nd-factory/contracts/rows/local";
import { type BrowserConnectionRow, browserConnectionCodec } from "@nd-factory/contracts/rows/local/browser-connections";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { type LocalBrowserRow, localBrowserCodec } from "@nd-factory/contracts/rows/users";
import { TABLE_PURPOSES } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { defaultApiDeps } from "../src/entries/api-fn.ts";
import { defaultScheduledDeps } from "../src/entries/local-purge-fn.ts";
import { human, INC, MCH, MEMBER, OWNER, SES, TEAM, uuid } from "./modules/world.ts";

// 中継の接続を切る処理（modules/local/relay-links.ts）を、起点が操作と定期ジョブに渡しているか。切る中身は modules/browser-connections.test.ts が見る。
// 結んだ接続の無い行を使い、接続を管理する AWS の API は呼ばせない

const AT = "2026-12-01T00:00:00.000Z";
const EDITOR = `edt_${uuid(0x61)}`;
const CHROME = `lbr_${uuid(0x62)}`;
const TICKETS = "acme-test-tickets";
const ENV = {
  ...Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`])),
  EDITOR_TABLE: TICKETS,
  EDITOR_RELAY_URL: "wss://relay.example.com/acme-test-ws",
  EDITOR_RELAY_ENDPOINT: "https://relay.example.com/acme-test-ws",
  AWS_REGION: "us-west-2",
};
const BASE = { schema_version: 1, version: 1, incarnation: INC } as const;
const connection = {
  ...BASE, machine_id: MCH, connection_id: `bcn_${uuid(0x63)}`, session_id: SES, team_id: TEAM, user_id: OWNER, purpose: "目的の文の見本", origins: ["https://staging.example.com"], state: "open", challenge: "a".repeat(43), end_reason: null, created_at: AT, updated_at: AT, expire_at: 4_000_000_000,
  link: { editor_id: EDITOR, local_browser_id: CHROME, cognito_sub: `sub-${OWNER}`, login_session_id: "session-1", runtime_ticket: "issued", opened_at: AT, linked_at: AT },
} as BrowserConnectionRow;
const chrome = { ...BASE, local_browser_id: CHROME, user_id: OWNER, name: "macOS の Chrome", os: "macos", public_key: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"), origins: [], created_at: AT } as LocalBrowserRow;
const machine = { ...BASE, user_id: OWNER, machine_id: MCH, name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT } as unknown as MachineRow;
const ROWS: readonly Record<string, unknown>[] = [
  writeRow(machineCodec, machine),
  writeRow(browserConnectionCodec, connection),
  writeRow(localBrowserCodec, chrome),
  writeRow(globalFlagCodec, { ...BASE, name: "local_browser", on: true, updated_at: AT }),
];

/** 鍵で行を返し、チケットの表で閉じたエディターを控える文書のクライアント */
function client(rows = ROWS) {
  const closed: unknown[] = [];
  const send = async (command: unknown) => {
    if (command instanceof QueryCommand) {
      const { ":kp": pk, ":ks": sk = "" } = command.input.ExpressionAttributeValues as Record<string, string>;
      return { Items: rows.filter((row) => row["pk"] === pk && String(row["sk"]).startsWith(sk)) };
    }
    if (command instanceof GetCommand) return { Item: rows.find((row) => row["pk"] === command.input.Key?.["pk"] && row["sk"] === command.input.Key?.["sk"]) };
    if (command instanceof DeleteCommand && command.input.TableName === TICKETS) closed.push(command.input.Key?.["pk"]);
    return {};
  };
  return { closed, client: { send } as unknown as DynamoDBDocumentClient };
}

describe("起点の配線", () => {
  it.each([
    ["sessions.delete", {}],
    ["local_browsers.delete", { local_browser_id: CHROME }],
  ])("%s は、確定の後に手元の Chrome への接続を閉じる", async (name, item) => {
    const at = client();
    const { handlers, db, clock } = defaultApiDeps(ENV, at.client);
    const out = await handlers[name]!(item, { principal: human(OWNER), db, clock, sessionRevokedAt: null } as unknown as HandlerContext);
    expect(out.result).toMatchObject({ ok: true });
    expect(at.closed).toEqual([]);
    await out.afterCommit?.();
    expect(at.closed).toEqual([`EDITOR#${EDITOR}`]);
  });

  it("席を外れる操作は、確定の後に、外れた開発者モードの接続を閉じる", async () => {
    // 開発者モードの行もセッションの行も無いので、つないだ接続は、もう開発者モードでない
    const rows = ROWS.map((row) => (row["connection_id"] === undefined ? row : { ...row, developer_mode: true }));
    const at = client([...rows, writeRow(teamCodec, { ...BASE, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }), ...[OWNER, MEMBER].map((user_id) => writeRow(seatCodec, { ...BASE, team_id: TEAM, user_id, role: "owner", added_at: AT }))]);
    const { handlers, db, clock } = defaultApiDeps(ENV, at.client);
    const out = await handlers["seats.leave"]!({ team_id: TEAM }, { principal: human(OWNER), db, clock } as unknown as HandlerContext);
    expect(out.result).toMatchObject({ ok: true });
    await out.afterCommit?.();
    expect(at.closed).toEqual([`EDITOR#${EDITOR}`]);
  });

  it("登録を解除したマシンの片付けは、手元の Chrome への接続を閉じる", async () => {
    const at = client();
    await defaultScheduledDeps(ENV, at.client).closeEditors(MCH);
    expect(at.closed).toEqual([`EDITOR#${EDITOR}`]);
  });
});
