// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 関数を起こす Lambda のクライアントを awsClient で作る（#88。横断の部品に Lambda の呼び出しは無い）
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { awsClient } from "@nd-factory/core/outbound";

export type LambdaSender = Pick<LambdaClient, "send">;

/** 関数を起こし、終わりを待たない */
export function eventInvoker(functionName: string, client: LambdaSender = awsClient(LambdaClient, "aws-control")): (event: object) => Promise<void> {
  return async (event) => {
    await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "Event", Payload: new TextEncoder().encode(JSON.stringify(event)) }));
  };
}
