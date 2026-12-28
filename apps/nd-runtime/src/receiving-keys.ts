import { join } from "node:path";
import type { ReceivingKeysListResponse } from "@nd-factory/contracts/machine-endpoint";
import { verifyReceivingKey } from "@nd-factory/core/receiving-key";
import { generateHybridIdentity, identityToRecipient } from "age-encryption";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// 受け取りキー（docs/nd-factory/detail/machine-security.md の「受け取りキー」）。再開用のコピーを開く age の鍵の組で、要求に署名する端末キーとは別のもの。
// 秘密鍵は状態ディレクトリのファイルから出さず、ログにも戻り値にも出さない

/** 状態ディレクトリの中の、秘密鍵のファイル名 */
export const RECEIVING_KEY_FILE = "receiving-key.txt";

/** この PC の公開鍵。鍵がまだ無いか、ファイルの中身が鍵でなければ、作って置く */
export async function ensureReceivingKey(dir: string): Promise<string> {
  const path = join(dir, RECEIVING_KEY_FILE);
  const kept = await readTextOrNull(path);
  const publicKey = kept === null ? null : await identityToRecipient(kept.trim()).catch(() => null);
  if (publicKey !== null) return publicKey;
  const identity = await generateHybridIdentity();
  await writeFileAtomic(path, `${identity}\n`, 0o600);
  return await identityToRecipient(identity);
}

export type ReceivingPeers = {
  /** 宛先に使ってよい PC と公開鍵 */
  readonly trusted: readonly { readonly machine_id: string; readonly public_key: string }[];
  /** 署名が合わず、使わない PC */
  readonly rejected: readonly string[];
};

/** API が返したほかの所有PC の公開鍵を、その PC の端末キーの署名で確かめて分ける */
export async function verifyPeers(keys: ReceivingKeysListResponse["keys"]): Promise<ReceivingPeers> {
  const checked = await Promise.all(keys.map(async ({ machine_id, fingerprint, signed_key }) => ({ machine_id, public_key: await verifyReceivingKey(signed_key, { machineId: machine_id, fingerprint }) })));
  return {
    trusted: checked.flatMap(({ machine_id, public_key }) => (public_key === null ? [] : [{ machine_id, public_key }])),
    rejected: checked.flatMap(({ machine_id, public_key }) => (public_key === null ? [machine_id] : [])),
  };
}
