import { resolve } from "node:path";
import { parseArgs as parseNodeArgs } from "node:util";
import { DescribeTableCommand, DynamoDBClient, RestoreTableToPointInTimeCommand } from "@aws-sdk/client-dynamodb";
import { fromIni } from "@aws-sdk/credential-providers";
import { DynamoDBDocumentClient, ScanCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { TABLES } from "@nd-factory/contracts/tables";
import { UTC_DATE_TIME } from "@nd-factory/contracts/values";
import { resourceName } from "../lib/naming.ts";
import { planConfirmValue, planRestore, type Restore, restoredTableName, type SecretsRow, type Skipped } from "../lib/secret-store-restore.ts";
import { loadSettingsFile } from "../lib/settings-file.ts";
import { type Target, resolveProfile } from "../setup/aws-reader.ts";

// シークレットを控えから戻すコマンド（手順は docs/operations/restore-secrets.md）。restore が時点の控えを別の名前のテーブルへ復元し、
// diff が今のテーブルに無い行を並べて止まり、copy が diff の確認の値と同じときだけ写す。KMS を呼ばず、暗号文も名前も表示しない

const USAGE = [
  "使い方:",
  "  npm run secret-restore -- restore --profile <profile> --settings <設定のファイル> --at <UTC の日時>",
  "  npm run secret-restore -- diff    --profile <profile> --settings <設定のファイル> --at <UTC の日時> [--except <シークレットの ID>]...",
  "  npm run secret-restore -- copy    --profile <profile> --settings <設定のファイル> --at <UTC の日時> [--except <シークレットの ID>]... --confirm <確認の値>",
].join("\n");

const COMMANDS = ["restore", "diff", "copy"] as const;
type Args = { kind: (typeof COMMANDS)[number]; profile: string; settings: string; at: string; except: string[]; confirm: string | undefined };
type UsageError = { kind: "usage"; message: string };

export type SecretTables = {
  startRestore: (from: string, to: string, at: Date) => Promise<void>;
  // テーブルの状態（ACTIVE など）。テーブルが無ければ null
  status: (table: string) => Promise<string | null>;
  readAll: (table: string) => Promise<SecretsRow[]>;
  // 1 件を 1 つのトランザクションで書く。取り消されたら（読んだ後に今のテーブルが変わったなど）、何も書かずに false
  write: (table: string, restore: Restore) => Promise<boolean>;
};

export type RestoreDeps = {
  // 利用者が渡した相対パスを解く場所
  cwd: string;
  nowMs: () => number;
  resolveProfile: (profile: string) => Promise<Target>;
  tables: (target: Target) => SecretTables;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

function parseArgs(argv: string[]): Args | UsageError {
  const usage = (message: string): UsageError => ({ kind: "usage", message });
  const [sub, ...rest] = argv;
  const kind = COMMANDS.find((name) => name === sub);
  if (kind === undefined) return usage("restore・diff・copy のどれかを指定する");
  let values;
  try {
    ({ values } = parseNodeArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        profile: { type: "string" },
        settings: { type: "string" },
        at: { type: "string" },
        except: { type: "string", multiple: true },
        confirm: { type: "string" },
      },
    }));
  } catch (e) {
    return usage((e as Error).message);
  }
  const { profile, settings, at, except = [], confirm } = values;
  if (!profile || !settings || !at) return usage("--profile・--settings・--at が要る");
  // 復元したテーブルの名前に時点を入れるので、秒までにそろえる
  if (!UTC_DATE_TIME.test(at) || at.includes(".")) return usage("--at は秒までの UTC の日時にする（例 2026-01-02T03:04:05Z）");
  if (kind === "restore" && except.length > 0) return usage("restore は --except を受けない");
  if ((kind === "copy") !== (confirm !== undefined)) return usage("--confirm は copy に要り、ほかでは受けない");
  return { kind, profile, settings, at, except, confirm };
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : "unknown";
}

export function secretTables(target: Target): SecretTables {
  const client = new DynamoDBClient({ region: target.region, credentials: fromIni({ profile: target.profile }) });
  const documents = DynamoDBDocumentClient.from(client);
  return {
    async startRestore(from, to, at) {
      await client.send(new RestoreTableToPointInTimeCommand({ SourceTableName: from, TargetTableName: to, RestoreDateTime: at }));
    },
    async status(table) {
      try {
        return (await client.send(new DescribeTableCommand({ TableName: table }))).Table?.TableStatus ?? null;
      } catch (e) {
        if (errorName(e) === "ResourceNotFoundException") return null;
        throw e;
      }
    },
    async readAll(table) {
      const rows: SecretsRow[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await documents.send(new ScanCommand({ TableName: table, ConsistentRead: true, ExclusiveStartKey: startKey }));
        rows.push(...((page.Items ?? []) as SecretsRow[]));
        startKey = page.LastEvaluatedKey;
      } while (startKey !== undefined);
      return rows;
    },
    async write(table, { secretId, rows, kept, mark }) {
      const sameSecret = { ConditionExpression: "secret_id = :id", ExpressionAttributeValues: { ":id": secretId } };
      const TransactItems = [
        ...rows.map((row) => ({ Put: { TableName: table, Item: row, ConditionExpression: "attribute_not_exists(pk)" } })),
        ...kept.map(({ pk, sk }) => ({ ConditionCheck: { TableName: table, Key: { pk, sk }, ...sameSecret } })),
        ...(mark === null ? [] : [{ Delete: { TableName: table, Key: { pk: mark.pk, sk: mark.sk } } }]),
      ];
      try {
        await documents.send(new TransactWriteCommand({ TransactItems }));
        return true;
      } catch (e) {
        if (errorName(e) === "TransactionCanceledException") return false;
        throw e;
      }
    },
  };
}

const SKIP_REASONS: Readonly<Record<Skipped["reason"], string>> = {
  except: "--except で除いた",
  name_taken: "同じ名前が登録し直されている",
  incomplete: "控えと今のテーブルを合わせても行が足りないか、行を読めない",
};

async function run(args: Args, deps: RestoreDeps): Promise<number> {
  const settings = loadSettingsFile(resolve(deps.cwd, args.settings));
  const target = await deps.resolveProfile(args.profile);
  const tables = deps.tables(target);
  const table = resourceName(settings, TABLES.secrets.suffix);
  const from = restoredTableName(settings, args.at);
  deps.stdout(`アカウント ${target.account}・リージョン ${target.region}・今のテーブル ${table}・復元したテーブル ${from}`);

  if (args.kind === "restore") {
    await tables.startRestore(table, from, new Date(args.at));
    deps.stdout("復元を始めた。終わったら、同じ --at で diff を打つ");
    return 0;
  }

  const status = await tables.status(from);
  if (status === null) throw new Error("復元したテーブルが無い。先に同じ --at で restore を打つ");
  if (status !== "ACTIVE") throw new Error(`復元が終わっていない（${status}）。しばらく待って打ち直す`);
  const [backup, current] = await Promise.all([tables.readAll(from), tables.readAll(table)]);
  const unknown = args.except.filter((id) => !backup.some((row) => row.secret_id === id));
  if (unknown.length > 0) throw new Error(`--except の ID が控えに無い: ${unknown.join(", ")}`);
  const plan = planRestore({ backup, current, except: new Set(args.except), nowSeconds: Math.floor(deps.nowMs() / 1000) });
  const confirm = planConfirmValue({ ...target, table, from }, plan);

  if (args.kind === "diff") {
    for (const { secretId, holderId, rows, mark } of plan.restores) {
      const deleted = mark === null ? "消した記録なし" : `消した時刻 ${String(mark.deleted_at)}・消した人 ${String(mark.deleted_by)}`;
      // 名前の行のソートキーは名前を含むので、行の種類だけを出す
      deps.stdout(`戻す ${secretId}（置き場 ${holderId}）: ${rows.map((row) => row.sk.split("#")[0]).join("・")}（${deleted}）`);
    }
    for (const { secretId, holderId, reason } of plan.skipped) deps.stdout(`戻さない ${secretId}（置き場 ${holderId}）: ${SKIP_REASONS[reason]}`);
    deps.stdout(`戻す ${plan.restores.length} 件・戻さない ${plan.skipped.length} 件`);
    deps.stdout(`確認の値: ${confirm}`);
    return 0;
  }

  if (args.confirm !== confirm) throw new Error("確認の値が違う。今のテーブルか --except が diff のときと違うので、diff を打ち直す。何も書いていない");
  const cancelled: string[] = [];
  for (const restore of plan.restores) {
    if (!(await tables.write(table, restore))) cancelled.push(restore.secretId);
  }
  deps.stdout(`${plan.restores.length - cancelled.length} 件を戻した`);
  if (cancelled.length === 0) return 0;
  deps.stderr(`書き込みが取り消され、戻していない（読んだ後に今のテーブルが変わったなど）: ${cancelled.join(", ")}。diff から打ち直す`);
  return 1;
}

export async function mainSecretRestore(argv: string[], deps: RestoreDeps): Promise<number> {
  const args = parseArgs(argv);
  if (args.kind === "usage") {
    deps.stderr(`${args.message}\n${USAGE}`);
    return 2;
  }
  try {
    return await run(args, deps);
  } catch (e) {
    deps.stderr(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await mainSecretRestore(process.argv.slice(2), {
    // npm run は最上位で打つため、利用者の打った場所は INIT_CWD にある
    cwd: process.env.INIT_CWD ?? process.cwd(),
    nowMs: () => Date.now(),
    resolveProfile,
    tables: secretTables,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  });
}
