import type { CloudTokens, SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { SCRIPT, SessionFailure, sessionNames, SHORT_MS, Superseded } from "../session-containers.ts";
import type { SessionValues } from "../session-secrets.ts";
import type { ManagerDeps } from "./host.ts";
import type { Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";
import type { SecretPlacer } from "./secrets.ts";

// クラウドとミッションの証明を、標準入力でコンテナの置き場へ書く（docs/nd-factory/detail/secrets.md の「渡し方」）

/** 証明を置く部品 */
export function createTokenPlacer(deps: ManagerDeps, { replaceScript }: ContainerFiles, { placeSecrets }: SecretPlacer) {
  const { docker, machineId, signal } = deps;

  /** クラウドの証明を標準入力でコンテナの置き場へ書く。証明を引数に載せない。`how` は session.sh の `cloud` の動き */
  const cloudScript = async (container: string, how: "write" | "empty" | "remove", tokens?: CloudTokens): Promise<boolean> => {
    const placed = await docker(["exec", "--interactive", container, ...SCRIPT, "cloud", how], { input: tokens === undefined ? "" : JSON.stringify(tokens), timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    return placed?.code === 0;
  };

  /** ミッションの証明を標準入力でコンテナの置き場へ書く。空の文字列なら、呼び方だけを置く。null なら消す */
  const placeMissionToken = async (sessionId: string, token: string | null): Promise<boolean> => {
    const { container } = sessionNames(sessionId, machineId);
    const mission = (how: "write" | "remove", input: string) => docker(["exec", "--interactive", container, ...SCRIPT, "mission-token", how], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (token === null) return (await mission("remove", ""))?.code === 0;
    const api = deps.missionApi?.() ?? null;
    if (api === null) return false;
    // nd ランタイムだけが新しくなったコンテナの手順は、まだ `mission-token` を知らない
    await replaceScript(container).catch(() => undefined);
    return (await mission("write", JSON.stringify({ api, token })))?.code === 0;
  };

  /** クラウドの証明を受け取って置く。受け取れなければ偽 */
  const takeCloudTokens: SessionValues["takeCloudTokens"] = async ({ session_id, generation }) =>
    await deps.receiveCloudTokens({ session_id, generation }).then(
      () => true,
      () => false,
    );

  /** 渡すと決めたクラウドの証明を受け取って置く。前に置いた証明は残さない */
  const placeCloudTokens = async (i: SessionInstruction, container: string, running: boolean): Promise<void> => {
    // 止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した証明を残さない。
    // 前の版の手順は `cloud` を知らないが、そのコンテナには証明も無いので、渡さないなら消せなくても続ける
    if (running && i.cloud_tokens === true) await replaceScript(container).catch(() => undefined);
    const removed = !running || (await cloudScript(container, "remove"));
    if (i.cloud_tokens !== true) return;
    if (!removed) throw new SessionFailure("secrets_unavailable", "");
    const received = await takeCloudTokens(i);
    if (signal?.aborted === true) throw new Superseded();
    if (!received) throw new SessionFailure("secrets_unavailable", "");
  };

  /** シークレットとクラウドの証明を置く。止めると置き場は空になる。動いているコンテナで始め直すときは、前に渡した値を残さない */
  const placeValues = async (i: SessionInstruction, container: string, running: boolean, keepsValues: boolean, step: Step): Promise<void> => {
    if (i.secrets === true || i.cloud_tokens === true) step("secrets");
    if (i.secrets === true || keepsValues) await placeSecrets(i, container);
    if (i.cloud_tokens === true || keepsValues) await placeCloudTokens(i, container, running);
  };

  return { cloudScript, takeCloudTokens, placeMissionToken, placeValues };
}
export type TokenPlacer = ReturnType<typeof createTokenPlacer>;
