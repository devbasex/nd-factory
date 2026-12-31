import { fileURLToPath } from "node:url";
import { DescribeTableCommand, DynamoDBClient, RestoreTableToPointInTimeCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mainSecretRestore, type SecretTables, secretTables } from "../bin/secret-store-restore.ts";
import type { SecretsRow } from "../lib/secret-store-restore.ts";
import { loadSettingsFile } from "../lib/settings-file.ts";

const SETTINGS = fileURLToPath(new URL("./fixtures/settings.json", import.meta.url));
const { prefix, environment } = loadSettingsFile(SETTINGS);
const CURRENT = `${prefix}-${environment}-db-secrets`;
const RESTORED = `${CURRENT}-restored-20260102t030405z`;
const AT = "2026-01-02T03:04:05Z";
const NOW = Date.parse("2026-01-03T00:00:00Z");
const TARGET = { profile: "acme-test", account: "123456789012", region: "us-west-2" };
const HOLDER = "team_00000000-0000-7000-8000-000000000001";
const USER = "usr_00000000-0000-7000-8000-000000000002";
const A = "sec_00000000-0000-7000-8000-00000000000a";
const B = "sec_00000000-0000-7000-8000-00000000000b";
const C = "sec_00000000-0000-7000-8000-00000000000c";

const base = (id: string) => ({ pk: `HOLDER#${HOLDER}`, schema_version: 1, incarnation: "11111111-1111-4111-8111-111111111111", secret_id: id, holder_id: HOLDER });
const secret = (id: string, name: string): SecretsRow => ({
  ...base(id),
  sk: `SECRET#${id}`,
  version: 3,
  name,
  kind: "env",
  delivery: "always",
  project_ids: [],
  has_value: true,
  updated_by: USER,
  updated_at: AT,
});
const value = (id: string, byte = 1): SecretsRow => ({ ...base(id), sk: `VALUE#${id}`, version: 2, ciphertext: new Uint8Array([byte, 2, 3]) });
const label = (id: string, name: string): SecretsRow => ({ ...base(id), sk: `NAME#${name}`, name });
const deleted = (id: string, name: string, expireAt = NOW / 1000 + 60): SecretsRow => ({
  ...base(id),
  sk: `DELETED#${id}`,
  name,
  deleted_by: USER,
  deleted_at: "2026-01-02T04:00:00Z",
  expire_at: expireAt,
});
const all = (id: string, name: string) => [secret(id, name), value(id), label(id, name)];

const keyOf = (key: Record<string, unknown>) => `${String(key.pk)}|${String(key.sk)}`;
const tableOf = (rows: readonly SecretsRow[]) => new Map(rows.map((row) => [keyOf(row), row]));

let stored: Map<string, Map<string, SecretsRow>>;
let status: string;
const rowsOf = (table: string | undefined) => {
  const rows = stored.get(table ?? "");
  if (rows === undefined) throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
  return rows;
};
const setTables = (backup: readonly SecretsRow[], now: readonly SecretsRow[]) => {
  stored = new Map([
    [RESTORED, tableOf(backup)],
    [CURRENT, tableOf(now)],
  ]);
};

// SDK の境目だけを偽物にし、道具が送る要求をそのままテーブルへ当てる
async function fakeSend(command: unknown): Promise<unknown> {
  if (command instanceof DescribeTableCommand) {
    rowsOf(command.input.TableName);
    return { Table: { TableStatus: status } };
  }
  if (command instanceof RestoreTableToPointInTimeCommand) {
    expect(command.input.RestoreDateTime).toEqual(new Date(AT));
    stored.set(command.input.TargetTableName ?? "", new Map(rowsOf(command.input.SourceTableName)));
    return {};
  }
  if (command instanceof ScanCommand) {
    // 1 行ずつのページにし、続きを読むことも通す
    const rows = [...rowsOf(command.input.TableName).values()];
    const start = command.input.ExclusiveStartKey;
    const index = start === undefined ? 0 : rows.findIndex((row) => keyOf(row) === keyOf(start)) + 1;
    const row = rows[index];
    if (row === undefined) return { Items: [] };
    return { Items: [row], LastEvaluatedKey: index + 1 < rows.length ? { pk: row.pk, sk: row.sk } : undefined };
  }
  if (command instanceof TransactWriteCommand) {
    const items = command.input.TransactItems ?? [];
    const held = items.every(({ Put, ConditionCheck }) => {
      if (Put) return !rowsOf(Put.TableName).has(keyOf(Put.Item ?? {}));
      if (ConditionCheck) return rowsOf(ConditionCheck.TableName).get(keyOf(ConditionCheck.Key ?? {}))?.secret_id === ConditionCheck.ExpressionAttributeValues?.[":id"];
      return true;
    });
    if (!held) throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
    for (const { Put, Delete } of items) {
      if (Put) rowsOf(Put.TableName).set(keyOf(Put.Item ?? {}), Put.Item as SecretsRow);
      if (Delete) rowsOf(Delete.TableName).delete(keyOf(Delete.Key ?? {}));
    }
    return {};
  }
  throw new Error("想定しない要求");
}

async function main(argv: string[], tables: SecretTables = secretTables(TARGET)) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await mainSecretRestore(argv, {
    cwd: "/",
    nowMs: () => NOW,
    resolveProfile: async () => TARGET,
    tables: () => tables,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const run = (command: string, args: string[] = [], tables?: SecretTables) =>
  main([command, "--profile", "acme-test", "--settings", SETTINGS, "--at", AT, ...args], tables);

async function confirmOf(args: string[] = []) {
  const diff = await run("diff", args);
  expect(diff.code, diff.err).toBe(0);
  return { diff, confirm: /確認の値: (\S+)/.exec(diff.out)?.[1] ?? "" };
}

async function diffAndCopy(args: string[] = []) {
  const { diff, confirm } = await confirmOf(args);
  const copy = await run("copy", [...args, "--confirm", confirm]);
  expect(copy.code, copy.err).toBe(0);
  return { diff, copy };
}

beforeEach(() => {
  status = "ACTIVE";
  vi.spyOn(DynamoDBClient.prototype, "send").mockImplementation(fakeSend as never);
  vi.spyOn(DynamoDBDocumentClient.prototype, "send").mockImplementation(fakeSend as never);
});
afterEach(() => vi.restoreAllMocks());

describe("シークレットを控えから戻すコマンド", () => {
  it("restore は、時点の控えを別の名前のテーブルへ復元し、今のテーブルを変えない", async () => {
    stored = new Map([[CURRENT, tableOf(all(A, "TOKEN_A"))]]);
    expect((await run("restore")).code).toBe(0);
    expect([...stored.keys()]).toEqual([CURRENT, RESTORED]);
    expect(rowsOf(CURRENT)).toEqual(tableOf(all(A, "TOKEN_A")));
  });

  it("今に無い行だけを暗号文のまま写し、その後に変えた値を変えない", async () => {
    const changed = [secret(B, "TOKEN_B"), value(B, 9), label(B, "TOKEN_B")];
    setTables([...all(A, "TOKEN_A"), ...all(B, "TOKEN_B")], changed);
    await diffAndCopy();
    expect(rowsOf(CURRENT)).toEqual(tableOf([...changed, ...all(A, "TOKEN_A")]));
  });

  it("フロントから消したシークレットは、消した記録を外して戻す", async () => {
    setTables(all(A, "TOKEN_A"), [deleted(A, "TOKEN_A")]);
    await diffAndCopy();
    expect(rowsOf(CURRENT)).toEqual(tableOf(all(A, "TOKEN_A")));
  });

  it("暗号文の行だけを失ったシークレットは、その行だけを戻す", async () => {
    const left = [{ ...secret(A, "TOKEN_A"), version: 7 }, label(A, "TOKEN_A")];
    setTables(all(A, "TOKEN_A"), left);
    await diffAndCopy();
    expect(rowsOf(CURRENT)).toEqual(tableOf([...left, value(A)]));
  });

  it("同じ名前が登録し直されていれば戻さない", async () => {
    const now = [deleted(A, "TOKEN"), ...all(B, "TOKEN")];
    setTables(all(A, "TOKEN"), now);
    expect((await diffAndCopy()).diff.out).toContain(`戻さない ${A}`);
    expect(rowsOf(CURRENT)).toEqual(tableOf(now));
  });

  it("--except のシークレットは戻さない", async () => {
    setTables([...all(A, "TOKEN_A"), ...all(B, "TOKEN_B")], [deleted(A, "TOKEN_A")]);
    await diffAndCopy(["--except", A]);
    expect(rowsOf(CURRENT)).toEqual(tableOf([deleted(A, "TOKEN_A"), ...all(B, "TOKEN_B")]));
  });

  it("控えの行が足りないシークレットは戻さない", async () => {
    setTables([secret(A, "TOKEN_A"), label(A, "TOKEN_A")], []);
    expect((await diffAndCopy()).diff.out).toContain(`戻さない ${A}`);
    expect(rowsOf(CURRENT).size).toBe(0);
  });

  it("別のプロジェクトへの渡し（#3674）の行は戻さず、元のシークレットだけを戻す", async () => {
    const [from, to] = ["prj_00000000-0000-7000-8000-000000000003", "prj_00000000-0000-7000-8000-000000000004"];
    const at = <R extends object>(row: R, holder: string) => ({ ...row, pk: `HOLDER#${holder}`, holder_id: holder });
    const shares = [
      { ...at(base(A), to), sk: `SHARED#${A}`, name: "TOKEN_A", team_id: HOLDER, from_project_id: from, from_team_id: HOLDER, shared_by: USER, shared_at: AT },
      { ...at(base(A), from), sk: `SHARED_TO#${A}#${to}`, to_project_id: to, to_team_id: HOLDER },
      { ...at(label(A, "TOKEN_A"), to), sk: `NAME#TOKEN_A#${HOLDER}`, team_id: HOLDER },
    ];
    const source = [{ ...at(secret(A, "TOKEN_A"), from), team_id: HOLDER }, at(value(A), from), { ...at(label(A, "TOKEN_A"), from), sk: `NAME#TOKEN_A#${HOLDER}`, team_id: HOLDER }];
    setTables([...source, ...shares], []);
    await diffAndCopy();
    expect(rowsOf(CURRENT)).toEqual(tableOf(source));
  });

  it("失った消した記録は、期限の内のものだけを戻す", async () => {
    setTables([deleted(A, "TOKEN_A"), deleted(B, "TOKEN_B", NOW / 1000 - 1)], []);
    await diffAndCopy();
    expect(rowsOf(CURRENT)).toEqual(tableOf([deleted(A, "TOKEN_A")]));
  });

  it("diff の後に今のテーブルとの差が変われば、copy は何も書かない", async () => {
    setTables([...all(A, "TOKEN_A"), ...all(B, "TOKEN_B")], []);
    const { confirm } = await confirmOf();
    stored.set(CURRENT, tableOf(all(B, "TOKEN_B")));
    expect((await run("copy", ["--confirm", confirm])).code).toBe(1);
    expect(rowsOf(CURRENT)).toEqual(tableOf(all(B, "TOKEN_B")));
  });

  it("読んだ後に同じ名前が登録されたシークレットは上書きせず、残りを戻して失敗で終わる", async () => {
    setTables([...all(A, "TOKEN_A"), ...all(B, "TOKEN_B")], []);
    const { confirm } = await confirmOf();
    const taken = label(C, "TOKEN_A");
    const tables = secretTables(TARGET);
    const racing: SecretTables = {
      ...tables,
      write: (table, restore) => {
        rowsOf(CURRENT).set(keyOf(taken), taken);
        return tables.write(table, restore);
      },
    };
    const copy = await run("copy", ["--confirm", confirm], racing);
    expect(copy.code).toBe(1);
    expect(copy.err).toContain(A);
    expect(rowsOf(CURRENT)).toEqual(tableOf([taken, ...all(B, "TOKEN_B")]));
  });

  it("シークレットの名前と暗号文を表示しない", async () => {
    setTables(all(A, "TOKEN_A"), [deleted(A, "TOKEN_A")]);
    const { diff, copy } = await diffAndCopy();
    expect(diff.out).toContain(A);
    const shown = [diff.out, diff.err, copy.out, copy.err].join("\n");
    expect(shown).not.toContain("TOKEN_A");
    expect(shown).not.toContain("1,2,3");
  });

  it("復元したテーブルが無ければ止まる", async () => {
    stored = new Map([[CURRENT, tableOf([])]]);
    expect(await run("diff")).toMatchObject({ code: 1, err: expect.stringContaining("restore") });
  });

  it("復元の途中なら止まる", async () => {
    setTables(all(A, "TOKEN_A"), []);
    status = "CREATING";
    expect(await run("diff")).toMatchObject({ code: 1, err: expect.stringContaining("CREATING") });
  });

  it.each([
    ["copy に確認の値が無い", ["copy", "--profile", "p", "--settings", "s", "--at", AT]],
    ["時点が UTC の日時でない", ["diff", "--profile", "p", "--settings", "s", "--at", "2026-01-02 03:04"]],
    ["知らないコマンド", ["delete"]],
  ])("使い方の誤りは 2 で終わる: %s", async (_name, argv) => {
    expect((await main(argv)).code).toBe(2);
  });
});
