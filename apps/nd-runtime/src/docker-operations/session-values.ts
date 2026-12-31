import { type CliFailure, clisOfSecretNames, type SessionCli } from "@nd-factory/contracts/machine-endpoint";
import type { SessionSecretsGiven, SessionValuesPlaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { CommandResult } from "../command.ts";
import { cliFailuresOf, exitCodeOf, SCRIPT, textOf } from "../session-containers.ts";
import { maskedResult } from "../session-secrets.ts";
import { type AreaOperations, type DockerOperationDeps, SESSION_USER } from "./area.ts";
import { execIn, placeBundle, updateClis } from "./session-files.ts";
import { DONE, settled } from "./session-host.ts";
import { ownSessionId } from "./sessions.ts";

// シークレットと証明の、Docker の決めた操作（docs/nd-factory/detail/secrets.md の「届ける道」）。
// 値は本体が受け取り、標準入力でコンテナの置き場へ書く。頼む側が渡すのはセッションの ID と世代だけで、結果にも値を載せない

const NOT_RECEIVED: SessionValuesPlaced = { problem: "not_received", text: "" };
/** 証明の手順の出力は、伏せる値に入れていないので、結果に載せない */
const placedOf = (placed: CommandResult): SessionValuesPlaced => ({ problem: placed.code === 0 ? null : "not_placed", text: "", ...exitCodeOf(placed) });

/** session.sh の手順を、セッションの利用者で打つ */
const stepIn = async (deps: DockerOperationDeps, sessionId: string, command: readonly string[], input: string) => await execIn(deps, sessionId, SESSION_USER, [...SCRIPT, ...command], input);

/** シークレットの組を置き場へ書く */
async function placeSecrets(deps: DockerOperationDeps, sessionId: string, secrets: readonly unknown[]): Promise<SessionValuesPlaced> {
  const placed = await stepIn(deps, sessionId, ["secrets"], JSON.stringify(secrets));
  if (placed.code !== 0) return { problem: "not_placed", text: textOf(maskedResult(placed, (await deps.maskOf(sessionId)) ?? (() => ""))), ...exitCodeOf(placed) };
  deps.sessionParts.values().secretsPlaced(sessionId);
  return placedOf(DONE);
}

/** 組を使うのに要るクラウドの CLI を入れ、入れられなかったものと、失敗した段と、最後に失敗した手順の終了コードを返す。入っていれば手順が何もしない */
async function missingClis(deps: DockerOperationDeps, sessionId: string, wanted: readonly SessionCli[]): Promise<Pick<SessionSecretsGiven, "missing_clis" | "cli_exit_code" | "cli_failures">> {
  if (wanted.length === 0) return { missing_clis: [] };
  const ready = await placeBundle(deps, sessionId, "clis_script");
  if (ready.code !== 0) return { missing_clis: [...wanted], cli_exit_code: ready.code };
  let failed: CommandResult | undefined;
  const failures: CliFailure[] = [];
  const missing: SessionCli[] = [];
  for (const cli of wanted) {
    const updated = await updateClis(deps, sessionId, [cli]);
    if (updated.code === 0) continue;
    missing.push(cli);
    failed = updated;
    failures.push(...(cliFailuresOf(updated).cli_failures ?? []));
  }
  return { missing_clis: missing, ...(failed === undefined ? {} : { cli_exit_code: failed.code }), ...(failures.length === 0 ? {} : { cli_failures: failures }) };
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
      return { ...(await placeSecrets(deps, session_id, received.secrets)), revision: placed, ...missing };
    }),
  session_cloud_tokens_place: async (deps, { session_id, generation }) =>
    await settled(async () => {
      await ownSessionId(deps, session_id);
      return (await deps.sessionParts.values().takeCloudTokens({ session_id, generation })) ? placedOf(DONE) : NOT_RECEIVED;
    }),
  session_cloud_tokens_remove: async (deps, { session_id }) => await settled(async () => placedOf(await stepIn(deps, session_id, ["cloud", "remove"], ""))),
  session_cloud_tokens_renew: async (deps, { session_id, tokens }) =>
    await settled(async () => {
      if (tokens === "none") return placedOf(await stepIn(deps, session_id, ["cloud", "empty"], ""));
      const received = deps.sessionParts.values().receivedCloudTokens(session_id);
      return received === null ? NOT_RECEIVED : placedOf(await stepIn(deps, session_id, ["cloud", "write"], JSON.stringify(received)));
    }),
  session_mission_token_prepare: async (deps, { session_id }) =>
    await settled(async () => {
      const api = deps.sessionParts.values().missionApi();
      if (api === null) return { problem: "not_placed", text: "" };
      // 前の版の手順は `mission-token` を知らない。入れ替えられなければ、今ある手順で試す
      await placeBundle(deps, session_id, "script");
      return placedOf(await stepIn(deps, session_id, ["mission-token", "write"], JSON.stringify({ api, token: "" })));
    }),
  session_mission_token_remove: async (deps, { session_id }) => await settled(async () => placedOf(await stepIn(deps, session_id, ["mission-token", "remove"], ""))),
} satisfies Partial<AreaOperations<"session_containers">>;
