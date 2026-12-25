import type { Settings } from "@nd-factory/contracts/settings";
import type { Stack } from "aws-cdk-lib";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { IFunction } from "aws-cdk-lib/aws-lambda";
import { addValueKey } from "./secret-store.ts";
import { ServiceTable } from "./service-table.ts";

// コネクタの保管: 相手の token とアプリの秘密を暗号化する専用の KMS の鍵と、表 connectors（docs/nd-factory/connectors.md の「保管と更新」）。
// 鍵は、まだどの関数にも使わせない。復号は、中継の関数を足すときに、その関数だけに許す

export function addConnectorStore(stack: Stack, s: Settings): ServiceTable {
  addValueKey(stack, "ConnectorsKey", "コネクタの相手の token とアプリの秘密の暗号化");
  return new ServiceTable(stack, "DbConnectors", { purpose: "connectors", names: s });
}

/** コネクタの証明を発行する関数（apps/api/src/modules/local/connector-proofs.ts）に、行を足すことだけを許す。接続と暗号文の行は読ませない */
export function grantConnectorProofs(fn: IFunction, connectors: ServiceTable): void {
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [connectors.table.tableArn] }));
}
