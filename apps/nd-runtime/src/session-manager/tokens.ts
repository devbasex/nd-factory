import type { CloudTokens, ConnectorProof } from "@nd-factory/contracts/machine-endpoint";
import { SCRIPT, sessionNames, SHORT_MS } from "../session-containers.ts";
import type { SessionValues } from "../session-secrets.ts";
import type { ManagerDeps } from "./host.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { ValuePlacement } from "./value-placement.ts";

// クラウド・ミッション・コネクタの証明の値を持ち、標準入力でコンテナの置き場へ書く（docs/nd-factory/detail/secrets.md の「渡し方」）

/** 証明を置く部品 */
export function createTokenPlacer(deps: ManagerDeps, { replaceScript }: ContainerFiles, { placeValue, prepareMissionToken }: ValuePlacement) {
  const { docker, machineId, signal } = deps;

  /** 入れ替えの途中の証明。仕事には値を渡さず、書く操作（docker-operations/session-values.ts）がここから読む */
  const received = new Map<string, CloudTokens>();

  /** 動いているコンテナの証明を入れ替える。null なら空にする。できたら真 */
  const renewCloudTokens = async (sessionId: string, tokens: CloudTokens | null): Promise<boolean> => {
    if (tokens === null) return await deps.jobs.renew_cloud_tokens({ session_id: sessionId, tokens: "none" });
    received.set(sessionId, tokens);
    try {
      return await deps.jobs.renew_cloud_tokens({ session_id: sessionId, tokens: "received" });
    } finally {
      received.delete(sessionId);
    }
  };
  const receivedCloudTokens: SessionValues["receivedCloudTokens"] = (sessionId) => received.get(sessionId) ?? null;

  /** 本体が持つ証明を、標準入力でコンテナの置き場へ書く。証明を引数に載せない。`command` は session.sh の手順 */
  const writeToken = async (sessionId: string, command: readonly string[], input: string): Promise<boolean> => {
    const { container } = sessionNames(sessionId, machineId);
    return (await docker(["exec", "--interactive", container, ...SCRIPT, ...command], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null))?.code === 0;
  };

  /** ミッションの証明を置く。空の文字列なら、呼び方だけを置く。null なら消す */
  const placeMissionToken = async (session_id: string, token: string | null): Promise<boolean> => {
    if (token === null) return (await placeValue({ name: "session_mission_token_remove", session_id }))?.problem === null;
    if (token === "") return (await prepareMissionToken(session_id)).code === 0;
    const api = deps.missionApi?.() ?? null;
    if (api === null) return false;
    // nd ランタイムだけが新しくなったコンテナの手順は、まだ `mission-token` を知らない
    await replaceScript(session_id);
    return await writeToken(session_id, ["mission-token", "write"], JSON.stringify({ api, token }));
  };

  /** コネクタの証明と、中継を登録する形を置く。null なら消す */
  const placeConnectorProof = async (session_id: string, issued: ConnectorProof | null): Promise<boolean> => {
    if (issued === null) return await writeToken(session_id, ["connector", "remove"], "");
    // nd ランタイムだけが新しくなったコンテナの手順は、まだ `connector` を知らない
    await replaceScript(session_id);
    return await writeToken(session_id, ["connector", "write"], JSON.stringify({ proof: issued.proof, relay_url: issued.relay_url }));
  };

  /** クラウドの証明を受け取って置く。受け取れなければ偽 */
  const takeCloudTokens: SessionValues["takeCloudTokens"] = async ({ session_id, generation }) =>
    await deps.receiveCloudTokens({ session_id, generation }).then(
      () => true,
      () => false,
    );

  return { renewCloudTokens, receivedCloudTokens, takeCloudTokens, placeMissionToken, placeConnectorProof };
}
