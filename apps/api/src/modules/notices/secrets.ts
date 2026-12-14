// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 通知先の値は Secrets Manager の SDK で直に置く（横断の部品に Secrets Manager の呼び出しは無い）
import { CreateSecretCommand, DeleteSecretCommand, PutSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

// 通知先の値の秘密の器。器は通知先ごとに 1 つで、値は行・応答・ログに出さない

export type SecretStore = {
  // 既にある器には値を上書きする（同じ通知先を足し直した要求）
  put(name: string, value: string): Promise<void>;
  // 待ちの期間を置かずに消す。無い器でも失敗しない
  remove(name: string): Promise<void>;
};

export function createSecretStore(client: SecretsManagerClient): SecretStore {
  return {
    async put(name, value) {
      try {
        await client.send(new CreateSecretCommand({ Name: name, SecretString: value }));
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "ResourceExistsException") throw error;
        await client.send(new PutSecretValueCommand({ SecretId: name, SecretString: value }));
      }
    },
    async remove(name) {
      await client.send(new DeleteSecretCommand({ SecretId: name, ForceDeleteWithoutRecovery: true }));
    },
  };
}
