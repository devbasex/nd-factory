import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { type SessionValuesPlaced, sessionValuesPlaced } from "@nd-factory/contracts/runtime-channel/session-containers";
import { SessionFailure, Superseded } from "../session-containers.ts";
import type { InstructionDeps, SessionOperations } from "./host.ts";
import type { Step } from "./queue.ts";
import type { ContainerFiles } from "./container-files.ts";

// シークレットと証明を置くことを、値に触れずに頼む（docs/nd-factory/detail/secrets.md の「渡し方」）。値を持つのは secrets.ts と tokens.ts

/** シークレットと証明を置く頼み */
export function createValuePlacement({ signal }: InstructionDeps, { ask, runStep }: SessionOperations, { replaceScript }: ContainerFiles) {
  /** 値を置く決めた操作を頼む。値は操作の中で受け取り、引数にも結果にも載らない。打てなければ null */
  const placeValue = async (operation: DockerOperation): Promise<SessionValuesPlaced | null> => await ask(sessionValuesPlaced, operation).catch(() => null);

  /** 選ばれたシークレットを、コンテナのメモリの上の置き場へ書く。選んでいなければ空の組にする */
  const placeSecrets = async ({ session_id, generation, secrets }: SessionInstruction): Promise<void> => {
    const placed = await placeValue({ name: "session_secrets_place", session_id, generation, selected: secrets === true });
    if (signal?.aborted === true) throw new Superseded();
    if (placed?.problem !== null) throw new SessionFailure("secrets_unavailable", placed?.text ?? "", placed?.exit_code);
  };

  /** 読み込みのスクリプトがあり、後から渡した値を次のシェルから読めるか */
  const readsLiveSecrets = async (sessionId: string): Promise<boolean> => (await runStep(sessionId, { kind: "live_secrets" }).catch(() => null))?.code === 0;

  /** ミッションの証明の呼び方だけを置く。`code` は 0 なら置けた、null なら手順の失敗でない */
  const prepareMissionToken = async (session_id: string): Promise<{ readonly code: number | null }> => {
    const prepared = await placeValue({ name: "session_mission_token_prepare", session_id });
    return { code: prepared?.problem === null ? 0 : (prepared?.exit_code ?? null) };
  };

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

  return { placeValue, readsLiveSecrets, prepareMissionToken, placeValues };
}
export type ValuePlacement = ReturnType<typeof createValuePlacement>;
