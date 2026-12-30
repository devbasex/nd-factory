// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- ブラウザーの関数を呼ぶ Lambda のクライアントを awsClient で作る（横断の部品に Lambda の呼び出しは無い）
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { connectorBrowserAnswer } from "@nd-factory/contracts/connector-login";
import { awsClient } from "@nd-factory/core/outbound";
import type { ConnectorBrowser } from "../modules/connectors/ports.ts";

/** ログインの型のコネクタの手順を、ブラウザーの関数に頼む口（docs/nd-factory/connectors.md の「ログインの型」）。関数の名前が無ければ undefined で、ログインの型は使えない */
export function createConnectorBrowser(functionName: string | undefined, client: Pick<LambdaClient, "send"> = awsClient(LambdaClient, "connector-browser")): ConnectorBrowser | undefined {
  if (functionName === undefined || functionName === "") return undefined;
  return async (request) => {
    const { FunctionError, Payload } = await client.send(new InvokeCommand({ FunctionName: functionName, Payload: new TextEncoder().encode(JSON.stringify(request)) }));
    // 失敗の中身は、関数の例外の文で Cookie を含みうるので、写さない
    if (FunctionError !== undefined || Payload === undefined) throw new Error("ブラウザーの関数が失敗した");
    return connectorBrowserAnswer.parse(JSON.parse(new TextDecoder().decode(Payload)));
  };
}
