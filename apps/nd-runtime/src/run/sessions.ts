import type { CommandRunner } from "../command.ts";
import { createIsolatedDockerExec } from "../docker-config.ts";
import type { CollectorContext } from "../collect.ts";
import type { FeatureFlagHolder } from "../feature-flags.ts";
import type { RuntimeContainer } from "../runtime-container.ts";
import { createNdfSettingsDelivery } from "../ndf-setting-changes.ts";
import { readPcSettings, sessionSettingsReceiver } from "../ndf-settings.ts";
import { isMachineStopped } from "../pc-stops.ts";
import type { SessionPlace } from "../session-approvals.ts";
import { createCarryMaker } from "../session-carry-sender.ts";
import { createCloudTokenKeeper } from "../session-cloud-tokens.ts";
import { createSessionManager, sessionNames } from "../session-containers.ts";
import { createSessionGenerations } from "../session-generations.ts";
import { createHandoffReceiver } from "../session-handoffs.ts";
import { createSecretReceiver } from "../session-secrets.ts";
import type { RunBase } from "./base.ts";

// セッションのコンテナと、始める途中のセッションへ渡すもの（シークレット・クラウドの証明・引継ぎ文書・PC の設定）の受け取り手

export type Sessions = ReturnType<typeof createSessions>;

export type SessionsDeps = {
  readonly docker: CommandRunner;
  readonly collector: CollectorContext;
  readonly runtimeContainer: RuntimeContainer;
  readonly containersAllowed: () => boolean;
  readonly featureFlags: FeatureFlagHolder;
  /** ストレージが停止の段階にあり、新しいセッションと再開を断るか */
  readonly startsStopped: () => boolean;
  readonly beforeSidecar: (sessionId: string) => Promise<void>;
};

export function createSessions({ deps, dir, io, initial, keep, log, logger, machineId, now, signal, sleep, status, waker }: RunBase, { docker, collector, runtimeContainer, containersAllowed, featureFlags, startsStopped, beforeSidecar }: SessionsDeps) {
  /** 入れ替えるクラウドの証明の相手か期限が変わり、まだ状態ディレクトリへ書いていない */
  let cloudTokensChanged = false;
  const secretReceiver = createSecretReceiver(() => waker.wake());
  /** 「前のセッションから続ける」で始めるセッションの引継ぎ文書の受け取り（session-handoffs.ts） */
  const handoffReceiver = createHandoffReceiver(() => waker.wake());
  // 入れ替える相手だけを状態ディレクトリへ残し、起こし直しても入れ替えを続ける。証明は残さない
  const cloudTokenKeeper = createCloudTokenKeeper(
    {
      now,
      onDue: () => waker.wake(),
      place: async (sessionId, tokens) => await sessionContainers.placeCloudTokens(sessionId, tokens),
      onChange: () => {
        cloudTokensChanged = true;
      },
    },
    initial.cloud_tokens ?? [],
  );
  /** PC の設定を、コンテナの NDF へ渡す（ndf-setting-changes.ts） */
  const settingsDelivery = createNdfSettingsDelivery();
  const generations = createSessionGenerations(initial.session_generations ?? []);
  keep(() => {
    cloudTokensChanged = false;
    return { cloud_tokens: cloudTokenKeeper.records(), session_generations: generations.records() };
  });
  /** 停止の後に、別の PC で再開するためのコピーを作って送る（session-carry-sender.ts） */
  const carries = createCarryMaker({
    dir,
    machineId,
    docker,
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    containerArgs: async (sessionId, seconds) => await sessionContainers.carryArgs(sessionId, seconds),
    containerName: (sessionId) => sessionNames(sessionId, machineId).carry,
    bundlePath: collector.bundlePath,
    enabled: () => featureFlags.isOn("session_move") && !status.paused && !startsStopped(),
    now,
    sleep: async (ms) => await sleep(ms),
    // eslint-disable-next-line no-restricted-globals -- 期限付きの送り先へ暗号文を送る。再送の方針は自分で持つ（送り直しは、新しい送り先を受け取ってから）
    fetch: deps.fetch ?? fetch,
    onDue: () => waker.wake(),
    onSent: (facts) => logger.info("session_carry_sent", facts),
    onProblem: log,
    signal,
  });
  const sessionContainers = createSessionManager({
    dir,
    machineId,
    docker,
    collectorName: collector.name,
    collectorReplaced: runtimeContainer.open,
    bundlePath: collector.bundlePath,
    signal,
    now,
    containersAllowed,
    usesMissionScenarios: () => featureFlags.isOn("mission_scenarios"),
    receiveSecrets: async (session) => (await secretReceiver.receive(session)).secrets,
    receiveGivenSecrets: secretReceiver.receive,
    receiveCloudTokens: cloudTokenKeeper.receive,
    receiveHandoff: handoffReceiver.receive,
    forgetCloudTokens: cloudTokenKeeper.forget,
    deliverSettings: async (sessionId, container) => await settingsDelivery.sync(sessionId, sessionSettingsReceiver(collector.docker, container, signal), await readPcSettings(io.env, io.home)),
    machineStopped: async () => await isMachineStopped(dir),
    onReport: () => waker.wake(),
    onProblem: (reason) => log("session_container_problem", { reason }),
    // プロジェクトのイメージに、どのコミットの Dockerfile を使うか（project-images.md の「守り」）
    onProjectDockerfile: (facts) => logger.info("session_project_dockerfile", facts),
    // 増えたときだけ呼ばれるので、間引かずに残す
    onOutOfMemory: (session_id, killed, total) => logger.warn("session_out_of_memory", { session_id, killed, total }),
    onTmpNotCleared: (session_id, left, kilobytes) => logger.warn("session_tmp_not_cleared", { session_id, left, kilobytes }),
    startsStopped,
    beforeSidecar,
    releaseCarry: carries.release,
  });
  /** 動いているセッションのコンテナ。会話のコンテナの ID は、セッションの ID と同じ */
  const sessionPlaces = async (): Promise<SessionPlace[]> =>
    ((await sessionContainers.state()).sessions ?? []).flatMap((s) => (s.state === "running" ? [{ container_id: s.session_id, run: (command: string) => sessionContainers.runnerOf(s.session_id, command) }] : []));
  return {
    manager: sessionContainers,
    places: sessionPlaces,
    /** セッションのコンテナの名前 */
    containerOf: (sessionId: string): string => sessionNames(sessionId, machineId).container,
    generations,
    carries,
    secretReceiver,
    handoffReceiver,
    cloudTokenKeeper,
    cloudTokensChanged: (): boolean => cloudTokensChanged,
    settingsDelivery,
  };
}
