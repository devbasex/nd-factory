import { clisOfSecretNames, type SessionCli } from "@nd-factory/contracts/machine-endpoint";
import type { SessionSecretsGiven, SessionValuesPlaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import { SCRIPT, textOf } from "../session-containers.ts";
import { maskedResult } from "../session-secrets.ts";
import { type AreaOperations, type DockerOperationDeps, SESSION_USER } from "./area.ts";
import { execIn, placeBundle, updateClis } from "./session-files.ts";
import { settled } from "./session-host.ts";
import { ownSessionId } from "./sessions.ts";

// シークレットと証明の、Docker の決めた操作（docs/nd-factory/detail/secrets.md の「届ける道」）。
// 値は本体が受け取り、標準入力でコンテナの置き場へ書く。頼む側が渡すのはセッションの ID と世代だけで、結果にも値を載せない

const NOT_RECEIVED: SessionValuesPlaced = { problem: "not_received", text: "" };
/** 証明の手順の出力は、伏せる値に入れていないので、結果に載せない */
const placedOf = (placed: boolean): SessionValuesPlaced => ({ problem: placed ? null : "not_placed", text: "" });

/** session.sh の手順を、セッションの利用者で打つ */
const stepIn = async (deps: DockerOperationDeps, sessionId: string, command: readonly string[], input: string) => await execIn(deps, sessionId, SESSION_USER, [...SCRIPT, ...command], input);

/** シークレットの組を置き場へ書く */
async function placeSecrets(deps: DockerOperationDeps, sessionId: string, secrets: readonly unknown[]): Promise<SessionValuesPlaced> {
  const placed = await stepIn(deps, sessionId, ["secrets"], JSON.stringify(secrets));
  if (placed.code !== 0) return { problem: "not_placed", text: textOf(maskedResult(placed, (await deps.maskOf(sessionId)) ?? (() => ""))) };
  deps.sessionParts.values().secretsPlaced(sessionId);
  return placedOf(true);
}

/** 組を使うのに要るクラウドの CLI を入れ、入れられなかったものを返す。入っていれば手順が何もしない */
async function missingClis(deps: DockerOperationDeps, sessionId: string, wanted: readonly SessionCli[]): Promise<SessionCli[]> {
  if (wanted.length === 0) return [];
  const ready = (await placeBundle(deps, sessionId, "clis_script")).code === 0;
  const missing: SessionCli[] = [];
  for (const cli of wanted) if (!ready || (await updateClis(deps, sessionId, [cli])).code !== 0) missing.push(cli);
  return missing;
}

export const VALUE_OPERATIONS = {
  session_secrets_place: async (deps, { session_id, generation, selected }) =>
    await settled(async () => {
      await ownSessionId(deps, session_id);
      const secrets = await deps.sessionParts.values().takeSecrets({ session_id, generation }, selected);
      return secrets === null ? NOT_RECEIVED : await placeSecrets(deps, session_id, secrets);
    }),
  session_secrets_give: async (deps, { session_id, generation, revision }) =>
    await settled(async (): Promise<SessionSecretsGiven> => {
      await ownSessionId(deps, session_id);
      const received = await deps.sessionParts.values().takeGivenSecrets({ session_id, generation });
      const placed = received?.revision ?? revision;
      if (received === null || placed < 1) return { ...NOT_RECEIVED, revision: placed, missing_clis: [] };
      // 置いた知らせを読んだ AI が、まだ入っていない CLI を打たないよう、先に入れる
      const missing = await missingClis(deps, session_id, clisOfSecretNames(received.secrets.map(({ name }) => name)));
      return { ...(await placeSecrets(deps, session_id, received.secrets)), revision: placed, missing_clis: missing };
    }),
  session_cloud_tokens_place: async (deps, { session_id, generation }) =>
    await settled(async () => {
      await ownSessionId(deps, session_id);
      return (await deps.sessionParts.values().takeCloudTokens({ session_id, generation })) ? placedOf(true) : NOT_RECEIVED;
    }),
  session_cloud_tokens_remove: async (deps, { session_id }) => await settled(async () => placedOf((await stepIn(deps, session_id, ["cloud", "remove"], "")).code === 0)),
  session_cloud_tokens_renew: async (deps, { session_id, tokens }) =>
    await settled(async () => {
      if (tokens === "none") return placedOf((await stepIn(deps, session_id, ["cloud", "empty"], "")).code === 0);
      const received = deps.sessionParts.values().receivedCloudTokens(session_id);
      return received === null ? NOT_RECEIVED : placedOf((await stepIn(deps, session_id, ["cloud", "write"], JSON.stringify(received))).code === 0);
    }),
  session_mission_token_prepare: async (deps, { session_id }) =>
    await settled(async () => {
      const api = deps.sessionParts.values().missionApi();
      if (api === null) return placedOf(false);
      // 前の版の手順は `mission-token` を知らない。入れ替えられなければ、今ある手順で試す
      await placeBundle(deps, session_id, "script");
      return placedOf((await stepIn(deps, session_id, ["mission-token", "write"], JSON.stringify({ api, token: "" }))).code === 0);
    }),
  session_mission_token_remove: async (deps, { session_id }) => await settled(async () => placedOf((await stepIn(deps, session_id, ["mission-token", "remove"], "")).code === 0)),
} satisfies Partial<AreaOperations<"session_containers">>;
