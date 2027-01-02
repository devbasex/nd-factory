import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { type DynamoDBDocumentClient, PutCommand, type TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { readRow } from "@nd-factory/contracts/row-codec";
import { machineMarkCodec, sessionMarkCodec } from "@nd-factory/contracts/rows/local/change-marks";
import { TABLES } from "@nd-factory/contracts/tables";
import { describe, expect, it } from "vitest";
import { MARK_RULES, marksOf, transactionsOf, withMarks } from "../src/change-marks.ts";
import { cond, deleteIfVersion, putIfAbsent, TRANSACT_MAX_ITEMS, type TransactItem, writeAtomically, writeOne, WriteSpecError } from "../src/conditional-write.ts";
import { createDb, type Row, TABLE_PURPOSES, type TableNames } from "../src/db.ts";
import { fakeTable } from "./fakes/table.ts";

// 変化の印（docs/nd-factory/detail/database.md の「印を進める場所」）。書いた行の種類に当たる番号が、同じトランザクションで進むこと

const uuidOf = (n: number): string => `01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;
const MCH = `mch_${uuidOf(1)}`;
const USR = `usr_${uuidOf(1)}`;
const SES = `ses_${uuidOf(1)}`;
const PK = `MACHINE#${MCH}`;
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

const put = (sk: string, columns: Record<string, unknown> = {}, pk = PK): TransactItem => ({ ...putIfAbsent({ table: "local", item: { pk, sk, schema_version: 1, ...columns } as Row, onConflict: "fail" }), condition: ANY });
const update = (sk: string, columns: Record<string, unknown>, pk = PK): TransactItem => ({
  table: "local",
  op: "update",
  key: { pk, sk },
  update: Object.entries(columns).map(([path, value]) => ({ kind: "set", path, value })),
  condition: ANY,
  onConflict: "fail",
});

const setup = () => {
  const table = fakeTable();
  const mark = () => table.row("local", { pk: PK, sk: "MARK" });
  const sessionMark = () => table.row("local", { pk: PK, sk: `MARK#${SES}` });
  return { table, db: table.db, mark, sessionMark };
};

describe("行の種類と番号の対応の表", () => {
  const kinds = [...TABLES.local.rows, ...TABLES.decisions.rows].map(({ name }) => name).sort();

  it("db-local と db-decisions の行の種類は、どれも番号か「進めない」か「書き手が指定する」に当たる", () => {
    expect(Object.keys(MARK_RULES).sort()).toEqual(kinds);
  });

  // PC の区切りとマシンの行のうち、ハートビートの応答と、nd ランタイムが指示・入力・頼みを受け取る要求が読む種類。
  // 種類を足したら、PC が受け取るかを決めてどちらかの一覧に足す
  const RECEIVED = [
    "machine", "detach_changes", "session_container", "session_editor", "session_terminal", "machine_status_link", "machine_status_read", "session_carry", "local_input", "github_request", "browser_connection",
    "queue_view", "talk_view", "first_guide_view", "own_issues", "acceptance_tests", "local_env", "ndf_view", "ndf_change", "ndf_pull", "auth_login", "cloud_setup", "secret_scan", "secret_transfer", "open_approval", "answered_digest",
  ];
  // 利用者とプロジェクトの区切りにあり、行から PC が決まらない種類。書き手が、渡る PC の asks を進める
  const RECEIVED_BY_OWNER = ["ndf_user_settings", "secret_check", "settings_backup", "acceptance_start", "approval", "answer"];
  const NOT_RECEIVED = [
    "machine_auth", "machine_pulse", "machine_bytes", "machine_proof", "machine_proofs_before", "machine_count", "registration", "retired_key", "connection", "receiving_key", "session_branches", "session_queue",
    "session_handoff", "local_session", "session_commands", "session_position", "status", "chunk", "talk_chunk", "tail", "setting_plan", "setting_change", "development_confirmation", "consultation_diff", "acceptance_test", "ndf_user_receipt", "ndf_values", "ndf_schema",
    "auth_states", "cloud_setup_latest", "dev_containers", "runs", "read_mark", "storage_watch", "front_watch", "storage_record", "sub_patrol_pointer", "purge_mark", "user_purge_mark", "team_purge_mark", "project_purge_mark", "machine_mark", "session_mark",
    "approval_ref", "approval_material", "mission_token", "session_number",
  ];

  it("どの種類も、PC が受け取るかを決めてある", () => {
    expect([...RECEIVED, ...RECEIVED_BY_OWNER, ...NOT_RECEIVED].sort()).toEqual(kinds);
  });

  it.each(RECEIVED)("PC が受け取る %s は、asks を進める", (kind) => {
    expect(marksOf(kind, { machine_id: MCH, container_id: SES }).flatMap(({ machine }) => machine ?? [])).toContain("asks");
  });
});

describe("書き込みと一緒に番号を進める", () => {
  it("2 行以上の書き込みでも 1 行だけの書き込みでも、対応する番号が進み、行の形に合う", async () => {
    const { db, mark, sessionMark } = setup();
    await writeAtomically(db, [put(`STATUS#${SES}#talk`, { expire_at: 1_800_000_000 }), put(`GITHUB#${SES}#r1`), update(`MACHINE_AUTH#${MCH}`, { server_nonce: "n" }, `USER#${USR}`)]);
    expect(mark()).toMatchObject({ user_id: USR, machine_id: MCH, status: 1, asks: 1, version: 1 });
    expect(sessionMark()).toMatchObject({ user_id: USR, container_id: SES, usage: 1, cards: 1, expire_at: 1_800_000_000 });
    expect([readRow(machineMarkCodec, mark()!).ok, readRow(sessionMarkCodec, sessionMark()!).ok]).toEqual([true, true]);

    const { incarnation } = mark()!;
    await writeOne(db, put(`QUEUE#${SES}`));
    await writeOne(db, put(`QUEUE#${SES}`));
    expect(mark()).toMatchObject({ user_id: USR, queues: 2, status: 1, version: 3, incarnation });
  });

  it.each([
    ["2 行以上の書き込み", (db: ReturnType<typeof setup>["db"], item: TransactItem) => writeAtomically(db, [item, put(`QUEUE#ses_other`)])],
    ["1 行だけの書き込み", (db: ReturnType<typeof setup>["db"], item: TransactItem) => writeOne(db, item)],
  ])("%s が条件の外れか衝突で断られたら、行も番号も変わらない", async (_name, write) => {
    const { table, db } = setup();
    await writeOne(db, put(`QUEUE#${SES}`));
    const before = table.rows("local");
    expect(await write(db, { ...put(`QUEUE#${SES}`), condition: cond.notExists("pk") })).toMatchObject({ ok: false, failed: [{ index: 0 }] });
    table.failNext("conflict", "conflict", "conflict", "conflict", "conflict", "conflict");
    await expect(write(db, put(`QUEUE#${SES}`))).rejects.toThrow();
    expect(table.rows("local")).toEqual(before);
  });

  it("期限や版だけの更新・照らし・進めないと決めた行・書き手が空にした書き込みでは、印の行を書かない", async () => {
    const { db, mark } = setup();
    const items: TransactItem[] = [update(`EDITOR#e1`, { expire_at: 1_800_000_000 }), { ...put(`CONTAINER#${SES}`), op: "check", condition: ANY }, put(`TAIL#${SES}#talk#f`), { ...put(`QUEUE#${SES}`), marks: [] }];
    expect(withMarks(items)).toBe(items);
    await writeAtomically(db, items);
    expect(mark()).toBeUndefined();
  });

  it("承認の依頼の行は、書き手が指定した番号だけを進める", async () => {
    const { db, mark } = setup();
    const approval: TransactItem = { ...put("APPROVAL#apr_1", {}, "PROJECT#prj_1"), table: "decisions" };
    await writeOne(db, approval);
    expect(mark()).toBeUndefined();
    await writeOne(db, { ...approval, marks: [{ machine_id: MCH, machine: ["approvals"] }] });
    expect(mark()).toMatchObject({ approvals: 1 });
    expect(mark()).not.toHaveProperty("asks");
  });

  it("番号の対応の表に無い表の行は、書き手が指定した番号だけを進める（#3814）", async () => {
    const { db, mark } = setup();
    const user: TransactItem = { ...put("USER", {}, `USER#${USR}`), table: "users" };
    await writeOne(db, user);
    expect(mark()).toBeUndefined();
    await writeOne(db, { ...user, marks: [{ machine_id: MCH, machine: ["asks"] }] });
    expect(mark()).toMatchObject({ asks: 1 });
  });

  it("セッションの分からない送った文の更新は、番号を進め忘れずに落ちる。書き手が指定すれば進む", async () => {
    const { db, sessionMark } = setup();
    const change = update("INPUT#i1", { state: "delivered" });
    expect(() => withMarks([change])).toThrow(WriteSpecError);
    await writeOne(db, { ...change, marks: marksOf("local_input", { machine_id: MCH, container_id: SES }) });
    expect(sessionMark()).toMatchObject({ inputs: 1 });
  });
});

describe("セッションの会話の番号", () => {
  const COLUMN = `s#${SES}`;
  const talk = (name: string) => update(`SESSION#${SES}#talk`, { name });

  it("会話が変わるたびに進み、止まったら列を外す。動かし直しても、前と同じ番号に戻らない", async () => {
    const { db, mark } = setup();
    const seen: unknown[] = [];
    for (const item of [talk("a"), talk("b"), update(`CONTAINER#${SES}`, { state: "stopped", step: null }), talk("c")]) {
      await writeOne(db, item);
      seen.push(mark()?.[COLUMN]);
    }
    expect(seen[2]).toBeUndefined();
    expect(new Set(seen).size).toBe(4);
  });

  it("ID に . を含むコンテナでも、ほかの列と混ざらない", async () => {
    const { db, mark } = setup();
    await writeOne(db, update("SESSION#acme-dev.1#talk", { name: "a" }));
    expect(mark()).toMatchObject({ "s#acme-dev.1": 1 });
  });

  it("セッションの行を消すとセッションの印を、PC の登録を外すと PC の印を、同じトランザクションで消す", async () => {
    const { db, mark, sessionMark } = setup();
    await writeAtomically(db, [put(`CONTAINER#${SES}`), put(`GITHUB#${SES}#r1`)]);
    expect(sessionMark()).toBeDefined();
    const absent = { kind: "absent" } as const;
    await writeOne(db, { ...deleteIfVersion({ table: "local", key: { pk: PK, sk: `CONTAINER#${SES}` }, expect: { version: absent, incarnation: absent }, onConflict: "fail" }), condition: ANY });
    expect(sessionMark()).toBeUndefined();
    expect(mark()).toMatchObject({ containers: 2 });
    await writeAtomically(db, [update(`MACHINE#${MCH}`, { state: "deleted" }, `USER#${USR}`), put("PURGE")]);
    expect(mark()).toBeUndefined();
  });
});

describe("DynamoDB へ送る命令", () => {
  const NAMES = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, `acme-dev-db-${purpose}`])) as unknown as TableNames;
  const clientOf = (failure?: Error) => {
    const sent: unknown[] = [];
    const client = { send: async (command: unknown) => (sent.push(command), failure === undefined ? {} : Promise.reject(failure)) } as unknown as DynamoDBDocumentClient;
    return { sent, db: createDb(client, NAMES) };
  };
  const cancelled = (...codes: string[]) => new TransactionCanceledException({ message: "cancelled", $metadata: {}, CancellationReasons: codes.map((Code) => ({ Code })) });

  it("番号を進める 1 行は、印の行と 1 つのトランザクションで送り、進めない 1 行は 1 行のまま送る", async () => {
    const { sent, db } = clientOf();
    await db.writeOne(update(`SESSION#${SES}#talk`, { name: "a" }));
    await db.writeOne(put(`HANDOFF#${SES}#h`));
    expect(sent[1]).toBeInstanceOf(PutCommand);
    const [, mark] = (sent[0] as TransactWriteCommand).input.TransactItems ?? [];
    expect(mark?.Update).toMatchObject({ TableName: "acme-dev-db-local", Key: { pk: PK, sk: "MARK" } });
    const { UpdateExpression = "", ExpressionAttributeNames: names = {} } = mark?.Update ?? {};
    const nameOf = (column: string) => Object.keys(names).find((key) => names[key] === column)!;
    expect(UpdateExpression).toContain(`${nameOf(`s#${SES}`)} = if_not_exists(${nameOf("version")}, `);
    expect(UpdateExpression).toMatch(new RegExp(`${nameOf("incarnation")} = if_not_exists\\(${nameOf("incarnation")}, :v\\d+\\)`));
  });

  it.each([
    ["条件の外れ", cancelled("ConditionalCheckFailed", "None"), "ConditionalCheckFailedException"],
    ["印の行の衝突", cancelled("None", "TransactionConflict"), "TransactionConflictException"],
    ["呼びすぎ（SDK が繰り返さないので、取り消しのまま返して繰り返させる）", cancelled("ThrottlingError", "None"), "TransactionCanceledException"],
  ])("1 行だけの書き込みの %s は、決まった名前の失敗で返る", async (_name, failure, name) => {
    await expect(clientOf(failure).db.writeOne(put(`QUEUE#${SES}`))).rejects.toMatchObject({ name });
  });

  it("分けた組は、印の行を含めてどれも 100 件に収まり、件を落とさない", () => {
    const items = Array.from({ length: 120 }, (_, n) => put(`STATUS#ses_${n}#talk`));
    const groups = transactionsOf(items, 7);
    expect(groups.flat()).toEqual(items);
    expect(Math.max(...groups.map((group) => withMarks(group).length + 7))).toBeLessThanOrEqual(TRANSACT_MAX_ITEMS);
  });
});
