import type { CloudTokens, ConnectorProof, SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SCRIPT, SessionFailure, sessionNames, SHORT_MS, Superseded } from "../session-containers.ts";
import type { SessionValues } from "../session-secrets.ts";
import type { ManagerDeps } from "./host.ts";
import type { Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { SecretPlacer } from "./secrets.ts";

// クラウド・ミッション・コネクタの証明を、標準入力でコンテナの置き場へ書く（docs/nd-factory/detail/secrets.md の「渡し方」）

/** 証明を置く部品 */
export function createTokenPlacer(deps: ManagerDeps, { replaceScript }: ContainerFiles, { placeSecrets, placeValue }: SecretPlacer) {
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

  /** ミッションの証明の呼び方だけを置く。`code` は 0 なら置けた、null なら手順の失敗でない */
  const prepareMissionToken = async (session_id: string): Promise<{ readonly code: number | null }> => {
    const prepared = await placeValue({ name: "session_mission_token_prepare", session_id });
    return { code: prepared?.problem === null ? 0 : (prepared?.exit_code ?? null) };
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

  /** 渡すと決めたクラウドの証明を受け取って置く。前に置いた証明は残さない */
  const placeCloudTokens = async ({ session_id, generation, cloud_tokens }: SessionInstruction, running: boolean): Promise<void> => {
    // 止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した証明を残さない。
    // 前の版の手順は `cloud` を知らないが、そのコンテナには証明も無いので、渡さないなら消せなくても続ける
    if (running && cloud_tokens === true) await replaceScript(session_id);
    const removed = !running || (await placeValue({ name: "session_cloud_tokens_remove", session_id }))?.problem === null;
    if (cloud_tokens !== true) return;
    if (!removed) throw new SessionFailure("secrets_unavailable", "");
    const placed = await placeValue({ name: "session_cloud_tokens_place", session_id, generation });
    if (signal?.aborted === true) throw new Superseded();
    if (placed?.problem !== null) throw new SessionFailure("secrets_unavailable", "");
  };

  /** シークレットとクラウドの証明を置く。止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した値を残さない */
  const placeValues = async (i: SessionInstruction, running: boolean, keepsValues: boolean, step: Step): Promise<void> => {
    if (i.secrets === true || i.cloud_tokens === true) step("secrets");
    if (i.secrets === true || keepsValues) await placeSecrets(i);
    if (i.cloud_tokens === true || keepsValues) await placeCloudTokens(i, running);
  };

  return { renewCloudTokens, receivedCloudTokens, takeCloudTokens, prepareMissionToken, placeMissionToken, placeConnectorProof, placeValues };
}
export type TokenPlacer = ReturnType<typeof createTokenPlacer>;
