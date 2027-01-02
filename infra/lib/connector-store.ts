import { fileURLToPath } from "node:url";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { CONNECTOR_CONTEXT } from "@nd-factory/contracts/rows/connectors";
import type { Settings } from "@nd-factory/contracts/settings";
import { Duration, type Stack } from "aws-cdk-lib";
import { ArnPrincipal, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { IKey, Key } from "aws-cdk-lib/aws-kms";
import { type Function as LambdaFunction, FunctionUrlAuthType, type IFunction, InvokeMode } from "aws-cdk-lib/aws-lambda";
import { Schedule, ScheduleExpression, ScheduleTargetInput } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import type { AppResourceNames } from "./naming.ts";
import { nodeFunction } from "./node-function.ts";
import { addValueKey } from "./secret-store.ts";
import { ServiceTable } from "./service-table.ts";

// コネクタの保管: 相手の token とアプリの秘密を暗号化する専用の KMS の鍵と、表 connectors（docs/nd-factory/connectors.md の「保管と更新」）
// と、それを使う中継の関数（同じ文書の「コネクタの中継」）。復号は中継の関数だけに許し、api-fn には暗号化だけを許す

export type ConnectorStore = { readonly key: Key; readonly table: ServiceTable };

export function addConnectorStore(stack: Stack, s: Settings): ConnectorStore {
  const key = addValueKey(stack, "ConnectorsKey", "コネクタの相手の token とアプリの秘密の暗号化");
  return { key, table: new ServiceTable(stack, "DbConnectors", { purpose: "connectors", names: s }) };
}

const CONNECTOR_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/connector-fn.ts", import.meta.url));
// 退会・席を外れたとき・チームの削除の後に残る接続を消す間隔。関数の上限より長くし、回が重ならないようにする
const CONNECTOR_PURGE_INTERVAL = Duration.minutes(10);

// 用途がコネクタの文脈でだけ、鍵を使わせる
const ONLY_CONNECTOR_VALUES = { StringEquals: { "kms:EncryptionContext:purpose": CONNECTOR_CONTEXT.purpose } };

type ConnectorFunctionProps = {
  // コネクタの証明を発行する、マシンの API の関数。中継の宛先を証明に添えて返す
  readonly machineApi: LambdaFunction;
  readonly names: Pick<AppResourceNames, "connectorFunction" | "connectorPurgeSchedule">;
  readonly webOrigin: string;
  readonly connectors: ConnectorStore;
  readonly localKey: IKey;
  readonly tables: Readonly<Record<"users" | "teams" | "projects" | "local" | "saas" | "audit" | "notices", ServiceTable>>;
};

/** コネクタの中継の関数（apps/api/src/entries/connector-fn.ts）と、関数の URL と、残せない接続を消すスケジュール。関数の URL は、マシンの API の関数の環境変数にも渡す */
export function addConnectorFunction(stack: Stack, { names, webOrigin, connectors, localKey, tables, machineApi }: ConnectorFunctionProps): LambdaFunction {
  const fn = nodeFunction(stack, "ConnectorFunction", {
    functionName: names.connectorFunction,
    entry: CONNECTOR_ENTRY,
    timeout: Duration.minutes(5),
    memorySize: 512,
    environment: {
      ...Object.fromEntries([connectors.table, ...Object.values(tables)].map((t) => [t.envName, t.table.tableName])),
      [API_ENV_NAMES.connectorsKeyId]: connectors.key.keyId,
      [API_ENV_NAMES.webOrigin]: webOrigin,
    },
    // 消し残しは次の回が消す
    retryAttempts: 0,
  });
  const allow = (actions: readonly string[], ...targets: readonly ServiceTable[]): void =>
    fn.addToRolePolicy(new PolicyStatement({ actions: actions.map((a) => `dynamodb:${a}`), resources: targets.map((t) => t.table.tableArn) }));
  allow(["GetItem", "Query", "Scan", "PutItem", "DeleteItem"], connectors.table);
  // 証明の確かめと、残せない接続の見分け
  allow(["GetItem"], tables.users, tables.teams, tables.local);
  // 前からの接続を入れるチームを決めるために、本人が席を持つチームを引く
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${tables.teams.table.tableArn}/index/user-seats`] }));
  // 区切りの読みは、プロジェクトのリポジトリに公開のものがあるかを確かめるため
  allow(["GetItem", "Query"], tables.projects);
  allow(["Query"], tables.saas);
  // 操作の記録と、認証の依頼ができたことの通知
  allow(["PutItem"], tables.audit, tables.notices);
  // 認証の依頼に待つセッションが残っているかを、本人の PC とそのセッションの行で確かめるため
  allow(["Query"], tables.local);
  // DynamoDB が、表 local を読むときに関数の権限で鍵を使う
  fn.addToRolePolicy(new PolicyStatement({ actions: ["kms:Decrypt", "kms:DescribeKey"], resources: [localKey.keyArn] }));
  // 更新した token を包み直すので、復号とデータキーの作成の両方を許す
  fn.addToRolePolicy(
    new PolicyStatement({
      actions: ["kms:Decrypt", "kms:GenerateDataKey"],
      resources: [connectors.key.keyArn],
      conditions: ONLY_CONNECTOR_VALUES,
    }),
  );
  // 呼ぶ人は、中継がコネクタの証明で確かめる。Claude Code は AWS の署名を付けられないので、URL の側では認証しない
  const { url } = fn.addFunctionUrl({ authType: FunctionUrlAuthType.NONE, invokeMode: InvokeMode.RESPONSE_STREAM });
  machineApi.addEnvironment(API_ENV_NAMES.connectorRelayUrl, url);
  new Schedule(stack, "ConnectorPurgeSchedule", {
    scheduleName: names.connectorPurgeSchedule,
    schedule: ScheduleExpression.rate(CONNECTOR_PURGE_INTERVAL),
    target: new LambdaInvoke(fn, { input: ScheduleTargetInput.fromObject({ scheduled: "purge" }) }),
  });
  return fn;
}

/**
 * 接続の操作（apps/api/src/modules/connectors/connections.ts）と、アカウントグループを消す操作に、表 connectors の読み書きと、受け取った token の暗号化を許す。
 * 復号は許さず、token の要る切断は、中継の関数を呼んで頼む
 */
export function grantConnections(fn: LambdaFunction, { key, table }: ConnectorStore, connectorFunction: LambdaFunction): void {
  fn.addEnvironment(table.envName, table.table.tableName);
  fn.addEnvironment(API_ENV_NAMES.connectorsKeyId, key.keyId);
  fn.addEnvironment(API_ENV_NAMES.connectorFunctionName, connectorFunction.functionName);
  fn.addToRolePolicy(new PolicyStatement({ actions: ["GetItem", "Query", "PutItem", "DeleteItem"].map((a) => `dynamodb:${a}`), resources: [table.table.tableArn] }));
  fn.addToRolePolicy(new PolicyStatement({ actions: ["kms:GenerateDataKey"], resources: [key.keyArn], conditions: ONLY_CONNECTOR_VALUES }));
  // 呼ぶ許可は、呼ばれる側に置く。api-fn のロールの方針は、管理ポリシーに分かれない大きさに収める（#590）
  connectorFunction.addPermission("DisconnectFromApi", { principal: new ArnPrincipal(fn.role!.roleArn), action: "lambda:InvokeFunction" });
}

/** コネクタの証明を発行する関数（apps/api/src/modules/local/connector-proofs.ts）に、行を足すことだけを許す。接続と暗号文の行は読ませない */
export function grantConnectorProofs(fn: IFunction, connectors: ServiceTable): void {
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [connectors.table.tableArn] }));
}
