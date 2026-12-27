import type { OneOffTask } from "@nd-factory/contracts/runtime-channel/session-containers";
import { RELAY_ROOT } from "../collect.ts";
import { authMounts, CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, LONG_MS, refuseUnsafeArgs, RELAY_VOLUME, SessionFailure, sessionNames, SHORT_MS, START_MS, volume, WORK } from "../session-containers.ts";
import { projectImage } from "../project-image.ts";
import { idRangeArgs, NARROW_INNER_USER } from "../sidecar-ids.ts";
import type { AreaOperations, DockerOperationDeps } from "./area.ts";
import { commonImage, hostOf, mustBeAllowed, mustOwnAuth, mustOwnVolume, settled } from "./session-host.ts";

// セッションのための一時のコンテナの、Docker の決めた操作。仕事ごとに、マウント・利用者・ネットワークと、打つ session.sh の手順を決める

/** 中の 0 番で、外とつながらずに動かす。渡すのは、置き場を用意するボリュームだけ */
const ROOT_OFFLINE = ["--user", "0", "--network", "none"];
const NO_CAPABILITY = ["--cap-drop", "ALL"];
const OFFLINE = [...NO_CAPABILITY, "--network", "none"];

/** 作業場所を作り直す一時のコンテナで、作業場所のボリュームを置く場所。イメージの /work を写せるよう、別の場所にする */
const FRESH_WORK = "/nd-fresh-work";

/** 相談のリポジトリの受け渡しのボリュームを、一時のコンテナの中でマウントする場所 */
const EXCHANGE = "/nd-exchange";
/** プロジェクトのイメージの起動の確かめ（project-images.md の「プロジェクトのイメージ」）。セッションの利用者で、会話の道具が起動する */
const PROJECT_IMAGE_CHECK = 'test "$(id -un)" = node && claude --version && ndf --version && tmux -V';
/** 起動の確かめを、一時のコンテナで打つ `docker` の引数 */
const projectImageCheckArgs = (tag: string): string[] => ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", tag, "sh", "-c", PROJECT_IMAGE_CHECK];

type OneOff = { readonly args: readonly string[]; readonly timeoutMs: number; readonly input?: string };

/** 認証と会話の受け渡しのボリュームを用意する */
async function ensureShared(deps: DockerOperationDeps, auth: string): Promise<void> {
  const { inspect, labels, must } = hostOf(deps);
  if ((await inspect("volume", auth, "shared")) === null) await must("container_failed", ["volume", "create", ...labels("shared", "auth"), auth]);
  // 開発コンテナと同じボリューム。あれば何もしない
  await must("container_failed", ["volume", "create", RELAY_VOLUME]);
}

/** 相談のリポジトリとブランチ。コンテナが変えられないラベルから読む */
async function consultationOf(deps: DockerOperationDeps, container: string, sessionId: string): Promise<{ repository: string; branch: string }> {
  const found = await hostOf(deps).inspect("container", container, sessionId);
  const labels = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels ?? {};
  const repository = labels[CONSULT_REPO_LABEL];
  if (repository === undefined) throw new SessionFailure("container_failed", "相談のセッションではありません");
  return { repository, branch: labels[CONSULT_BRANCH_LABEL] ?? "" };
}

/** 仕事の `docker` の引数。マウントするボリュームが自分のものかを確かめてから組む */
async function oneOffOf(deps: DockerOperationDeps, task: OneOffTask): Promise<OneOff> {
  const { ensureVolume, inspectContainer, oneOff, run } = hostOf(deps);
  const common = await commonImage(deps);
  const names = sessionNames("session_id" in task ? task.session_id : "", deps.machineId);
  const github = authMounts(names.auth, ["gh"]);
  /** 今のコンテナと同じイメージ。コンテナが無ければ共通のイメージ */
  const imageOfSession = async (sessionId: string): Promise<string> => (await inspectContainer(names.container, sessionId))?.image ?? common;
  switch (task.kind) {
    case "session_init":
      await ensureShared(deps, names.auth);
      return { args: oneOff(common, [...ROOT_OFFLINE, ...volume(names.auth, "/auth"), ...volume(RELAY_VOLUME, RELAY_ROOT)], ["init", task.session_id]), timeoutMs: SHORT_MS };
    case "repository_access":
      await mustOwnAuth(deps);
      return { args: oneOff(common, [...NO_CAPABILITY, ...authMounts(names.auth)], ["access", task.repository]), timeoutMs: SHORT_MS };
    case "project_dockerfile":
      await mustOwnAuth(deps);
      return { args: oneOff(common, [...NO_CAPABILITY, ...github], ["project-dockerfile", task.repository]), timeoutMs: START_MS };
    case "fresh_work":
      await ensureVolume(names.work, task.session_id);
      return { args: oneOff(common, [...ROOT_OFFLINE, ...volume(names.work, FRESH_WORK)], ["fresh-work", FRESH_WORK]), timeoutMs: START_MS };
    case "share_work":
      await mustOwnVolume(deps, names.work, task.session_id);
      return { args: oneOff(common, [...ROOT_OFFLINE, ...volume(names.work, WORK)], ["share", ...(task.narrow_ids ? [NARROW_INNER_USER] : [])]), timeoutMs: START_MS };
    case "id_range":
      return { args: idRangeArgs(common), timeoutMs: SHORT_MS };
    case "unsaved_work":
      await mustOwnVolume(deps, names.work, task.session_id);
      return { args: oneOff(await imageOfSession(task.session_id), [...OFFLINE, ...volume(names.work, WORK, ",readonly")], ["unsaved"]), timeoutMs: START_MS };
    case "consult_material":
      // GitHub のログインを渡すコンテナには、相談の作業場所をマウントしない
      await mustOwnAuth(deps);
      await mustOwnVolume(deps, names.exchange, task.session_id);
      return { args: oneOff(common, [...NO_CAPABILITY, ...volume(names.exchange, EXCHANGE), ...github], ["consult-material", task.project_id, task.repository, task.primary ? "yes" : "no", task.branch ?? "", task.since, ...task.doc_paths]), timeoutMs: LONG_MS };
    case "consult_materials":
      await mustOwnVolume(deps, names.exchange, task.session_id);
      await mustOwnVolume(deps, names.work, task.session_id);
      return { args: oneOff(common, [...NO_CAPABILITY, ...volume(names.exchange, EXCHANGE), "--network", "none", ...volume(names.work, WORK)], ["consult-materials", ...task.project_ids]), timeoutMs: LONG_MS };
    case "consult_diff": {
      const { repository, branch } = await consultationOf(deps, names.container, task.session_id);
      // 無いまま動かすと、Docker がイメージを取りに行く
      if ((await run(["image", "inspect", common])).code !== 0) throw new SessionFailure("container_failed", "共通のイメージがまだありません");
      await mustOwnVolume(deps, names.work, task.session_id);
      return { args: oneOff(common, [...OFFLINE, ...volume(names.work, WORK)], ["consult-diff", repository, branch]), timeoutMs: SHORT_MS };
    }
    case "consult_issue": {
      await mustOwnAuth(deps);
      const { repository, private: hidden, texts } = task.handover;
      return { args: oneOff(common, ["--interactive", ...NO_CAPABILITY, ...github], ["consult-issue", repository, hidden ? "private" : "public"]), timeoutMs: LONG_MS, input: JSON.stringify(texts) };
    }
    case "forget_relay":
      return { args: oneOff(await imageOfSession(task.session_id), [...ROOT_OFFLINE, ...volume(RELAY_VOLUME, RELAY_ROOT)], ["forget", task.session_id]), timeoutMs: SHORT_MS };
    case "project_image_check":
      return { args: projectImageCheckArgs(projectImage(task.image)), timeoutMs: START_MS };
  }
}

export const ONE_OFF_OPERATIONS = {
  one_off_run: async (deps, { task }) =>
    await settled(async () => {
      mustBeAllowed(deps);
      const { args, timeoutMs, input } = await oneOffOf(deps, task);
      refuseUnsafeArgs(args);
      return await hostOf(deps).run(args, timeoutMs, undefined, deps.onOutput, input);
    }),
} satisfies Partial<AreaOperations<"session_containers">>;
