// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 中継の関数を呼ぶ Lambda のクライアントを awsClient で作る（横断の部品に Lambda の呼び出しは無い）
import { InvokeWithResponseStreamCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { awsClient } from "@nd-factory/core/outbound";
import { z } from "zod";
import { connectorAccount, type Exchange } from "../modules/connectors/authorization.ts";
import { connectorTokens, type ToolArguments, toolArguments } from "../modules/connectors/cipher.ts";
import type { ConfirmationRef } from "../modules/connectors/confirmations.ts";
import { type ConnectionRef, type ToolsReading, toolsReading } from "../modules/connectors/connection-tools.ts";
import type { TeamCode, TeamTokens } from "../modules/connectors/connections.ts";
import type { DisconnectTarget, Removal } from "../modules/connectors/removal.ts";
import type { DisconnectEvent, ExchangeEvent, OpenArgumentsEvent, ReadToolsEvent, RevokeEvent } from "./connector-fn.ts";

// api-fn が、復号の要る仕事をコネクタの中継の関数に頼む口（docs/nd-factory/connectors.md の「保管と更新」）。切断（「消し方」）と、書き込みの確認の
// 中身の読み出し（「書き込みの確認」）と、チームのアプリでの認可コードの交換と、保存しない token の取り消しと、本人に見せる道具の読み出しを頼む。相手の token・確認の値・アプリの秘密を復号できるのは、中継の関数だけである

const REMOVALS: ReadonlySet<unknown> = new Set<Removal>(["revoked", "unrevoked", "changed"]);

type Lambda = Pick<LambdaClient, "send">;

/** 中継の関数を呼び、答えを待つ。中継の関数は応答を流す形なので、流れを読み切ってから読む。関数が失敗すれば投げる */
async function askRelay(functionName: string | undefined, client: Lambda, event: DisconnectEvent | OpenArgumentsEvent | ExchangeEvent | RevokeEvent | ReadToolsEvent): Promise<unknown> {
  if (functionName === undefined || functionName === "") throw new Error("コネクタの中継の関数の名前の環境変数が無い");
  const { EventStream } = await client.send(new InvokeWithResponseStreamCommand({ FunctionName: functionName, Payload: new TextEncoder().encode(JSON.stringify(event)) }));
  const chunks: Uint8Array[] = [];
  for await (const { PayloadChunk, InvokeComplete } of EventStream ?? []) {
    if (InvokeComplete?.ErrorCode !== undefined) throw new Error("コネクタの中継の関数が失敗した");
    if (PayloadChunk?.Payload !== undefined) chunks.push(PayloadChunk.Payload);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** 切断を頼み、結果を待つ。関数が失敗するか答えを読めなければ投げ、何も消えていないとも消えたとも決めない */
export function createDisconnector(functionName: string | undefined, client: Lambda = awsClient(LambdaClient, "connector-disconnect")): (target: DisconnectTarget) => Promise<Removal> {
  return async (target) => {
    const answer = await askRelay(functionName, client, { disconnect: target });
    if (!REMOVALS.has(answer)) throw new Error("コネクタの中継の関数の答えを読めない");
    return answer as Removal;
  };
}

/** 書き込みの確認が持つ値の復号を頼む。確認が無ければ null */
export function createArgumentsOpener(functionName: string | undefined, client: Lambda = awsClient(LambdaClient, "connector-disconnect")): (ref: ConfirmationRef) => Promise<ToolArguments | null> {
  return async ({ holder_id, confirmation_id }) => toolArguments.nullable().parse(await askRelay(functionName, client, { open_arguments: { holder_id, confirmation_id } }));
}

const exchanged = z.union([z.object({ kind: z.literal("issued"), tokens: connectorTokens, expiresIn: z.number().optional(), account: connectorAccount.optional() }), z.object({ kind: z.literal("insufficient"), missing: z.array(z.string()) }), z.object({ kind: z.enum(["rejected", "unreachable"]) })]);

/** チームのアプリで受けた認可コードの交換を頼む。関数が失敗するか答えを読めなければ投げる */
export function createCodeExchanger(functionName: string | undefined, client: Lambda = awsClient(LambdaClient, "connector-disconnect")): (code: TeamCode) => Promise<Exchange> {
  return async (code) => {
    const answer = exchanged.parse(await askRelay(functionName, client, { exchange_code: code }));
    return answer.kind === "issued" ? { ...answer, expiresIn: answer.expiresIn } : answer;
  };
}

/** チームのアプリで受け取り、保存しない token の取り消しを頼む。相手に届いたかを返す。関数が失敗するか答えを読めなければ投げる */
export function createTokenRevoker(functionName: string | undefined, client: Lambda = awsClient(LambdaClient, "connector-disconnect")): (tokens: TeamTokens) => Promise<boolean> {
  return async (tokens) => z.boolean().parse(await askRelay(functionName, client, { revoke_tokens: tokens }));
}

/** 本人に見せる道具を、相手から読むのを頼む。関数が失敗するか答えを読めなければ投げる */
export function createToolsReader(functionName: string | undefined, client: Lambda = awsClient(LambdaClient, "connector-disconnect")): (ref: ConnectionRef) => Promise<ToolsReading> {
  return async ({ holder_id, connection_id }) => toolsReading.parse(await askRelay(functionName, client, { read_tools: { holder_id, connection_id } }));
}
