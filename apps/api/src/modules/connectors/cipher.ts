import { type ServiceCookie, serviceCookies } from "@nd-factory/contracts/connector-login";
import { connectorContextOf, type ConnectorValueRef } from "@nd-factory/contracts/rows/connectors";
import { z } from "zod";
import { type Kms, openEnvelope, sealEnvelope } from "../secrets/envelope.ts";

// 相手の token・サービスの Cookie・書き込みの確認が持つ値の暗号化と復号（docs/nd-factory/connectors.md の「保管と更新」）。コネクタだけの鍵で包み、シークレットの鍵は使わない

// scope は、相手が返した access token の権限。返さなければ持たず、権限の範囲は分からないとして扱う
export const connectorTokens = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), scope: z.string().optional() });
export type ConnectorTokens = z.infer<typeof connectorTokens>;
/** 道具に渡す値 */
export const toolArguments = z.record(z.string(), z.unknown());
export type ToolArguments = z.infer<typeof toolArguments>;

export type ConnectorCipher = {
  seal(tokens: ConnectorTokens, ref: ConnectorValueRef): Promise<Uint8Array<ArrayBuffer>>;
  open(ciphertext: Uint8Array, ref: ConnectorValueRef): Promise<ConnectorTokens>;
  /** 書き込みの確認が持つ、道具に渡す値 */
  sealArguments(args: ToolArguments, ref: ConnectorValueRef): Promise<Uint8Array<ArrayBuffer>>;
  openArguments(ciphertext: Uint8Array, ref: ConnectorValueRef): Promise<ToolArguments>;
  /** ログインの型の接続が持つ、サービスの Cookie */
  sealCookies(cookies: readonly ServiceCookie[], ref: ConnectorValueRef): Promise<Uint8Array<ArrayBuffer>>;
  openCookies(ciphertext: Uint8Array, ref: ConnectorValueRef): Promise<ServiceCookie[]>;
  sealAppSecret(secret: string, ref: ConnectorValueRef): Promise<Uint8Array<ArrayBuffer>>;
  /** チームのアプリの登録の秘密。暗号文の中身は、相手が出した client secret の文字列そのまま */
  openAppSecret(ciphertext: Uint8Array, ref: ConnectorValueRef): Promise<string>;
};

export const createConnectorCipher = (keyId: string, client: Kms): ConnectorCipher => ({
  seal: (tokens, ref) => sealEnvelope(keyId, client, Buffer.from(JSON.stringify(tokens)), connectorContextOf(ref)),
  open: async (ciphertext, ref) => connectorTokens.parse(JSON.parse(await openEnvelope(keyId, client, ciphertext, connectorContextOf(ref)))),
  sealArguments: (args, ref) => sealEnvelope(keyId, client, Buffer.from(JSON.stringify(args)), connectorContextOf(ref)),
  openArguments: async (ciphertext, ref) => toolArguments.parse(JSON.parse(await openEnvelope(keyId, client, ciphertext, connectorContextOf(ref)))),
  sealCookies: (cookies, ref) => sealEnvelope(keyId, client, Buffer.from(JSON.stringify(cookies)), connectorContextOf(ref)),
  openCookies: async (ciphertext, ref) => serviceCookies.parse(JSON.parse(await openEnvelope(keyId, client, ciphertext, connectorContextOf(ref)))),
  sealAppSecret: (secret, ref) => sealEnvelope(keyId, client, Buffer.from(secret), connectorContextOf(ref)),
  openAppSecret: (ciphertext, ref) => openEnvelope(keyId, client, ciphertext, connectorContextOf(ref)),
});
