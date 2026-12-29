// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 切断のために中継の関数を呼ぶ Lambda のクライアントを awsClient で作る（横断の部品に Lambda の呼び出しは無い）
import { InvokeWithResponseStreamCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { awsClient } from "@nd-factory/core/outbound";
import type { DisconnectTarget, Removal } from "../modules/connectors/removal.ts";
import type { DisconnectEvent } from "./connector-fn.ts";

// api-fn が、コネクタの中継の関数に切断を頼む口（docs/nd-factory/connectors.md の「消し方」）。相手の token を復号できるのは、中継の関数だけである

const REMOVALS: ReadonlySet<unknown> = new Set<Removal>(["revoked", "unrevoked", "changed"]);

/** 切断を頼み、結果を待つ。中継の関数は応答を流す形なので、流れを読み切ってから読む。関数が失敗するか答えを読めなければ投げ、何も消えていないとも消えたとも決めない */
export function createDisconnector(functionName: string | undefined, client: Pick<LambdaClient, "send"> = awsClient(LambdaClient, "connector-disconnect")): (target: DisconnectTarget) => Promise<Removal> {
  return async (target) => {
    if (functionName === undefined || functionName === "") throw new Error("コネクタの中継の関数の名前の環境変数が無い");
    const event: DisconnectEvent = { disconnect: target };
    const { EventStream } = await client.send(new InvokeWithResponseStreamCommand({ FunctionName: functionName, Payload: new TextEncoder().encode(JSON.stringify(event)) }));
    const chunks: Uint8Array[] = [];
    for await (const { PayloadChunk, InvokeComplete } of EventStream ?? []) {
      if (InvokeComplete?.ErrorCode !== undefined) throw new Error("コネクタの中継の関数が失敗した");
      if (PayloadChunk?.Payload !== undefined) chunks.push(PayloadChunk.Payload);
    }
    const answer: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!REMOVALS.has(answer)) throw new Error("コネクタの中継の関数の答えを読めない");
    return answer as Removal;
  };
}
