import { readFile } from "node:fs/promises";
import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import missionScenarioList from "@nd-factory/contracts/generated/mission-scenarios.json" with { type: "json" };
import sessionSkillFiles from "@nd-factory/contracts/generated/session-skill-files.json" with { type: "json" };
import { APPROVAL_EVIDENCE_MODE, type ApprovalEvidence, approvalEvidenceFile } from "@nd-factory/contracts/approval-evidence";
import type { SessionPlugin, SharedDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import { PLUGIN_BYTES_MAX } from "@nd-factory/contracts/plugins";
import type { BundledFile, PlacedFile } from "@nd-factory/contracts/runtime-channel/session-containers";
import type { CommandResult } from "../command.ts";
import { onboardingDefinitions } from "../onboarding-command.ts";
import { IMAGE_RUNTIME, LONG_MS, SCRIPT, SHORT_MS } from "../session-containers.ts";
import { SESSION_FEATURES_FILE } from "../session-features.ts";
import { SESSION_LANGUAGE_FILE } from "../session-language.ts";
import { approvalFileCommand, fileCommand, scriptCommand, TMUX_CONF } from "../session-manager/container-files.ts";
import { CLI_UPDATE_MS, CLIS_SCRIPT } from "../session-manager/container-tools.ts";
import { pluginMark } from "../session-manager/placed-plugins.ts";
import { DOCKER_PROBLEM_FILE, ONBOARDING_FILE } from "../session-manager/missions.ts";
import { OLD_MANAGED_SETTINGS_FILE, PROJECT_IMAGE_FILE } from "../session-manager/start.ts";
import { SESSION_NUMBERS_FILE } from "../session-numbers.ts";
import { SESSION_PROJECT_FILE } from "../session-project.ts";
import { DOCUMENT_ENTRY, DOCUMENT_PLACE_FILE, placeDocumentsArgs } from "../shared-documents.ts";
import type { AreaOperations, DockerOperationDeps, SessionOperationParts } from "./area.ts";
import { hostOf, settled } from "./session-host.ts";
import { ownSessionId } from "./sessions.ts";

// 動いているセッションのコンテナへのファイルの配置の、Docker の決めた操作。管理者で打つのは、ここに書いた手順だけで、パスとコマンドは引数で選べない。
// 承認の証拠は、本人が答えた印なので、頼める操作にしない。本体が、サービスから受けた答えから置く

/** コンテナの中で打つのに要る部品 */
type ExecDeps = Pick<DockerOperationDeps, "docker" | "machineId"> & { readonly signal?: AbortSignal | undefined };

/** 会話の利用者には書けない場所に置くための利用者 */
const ROOT = "0";

/** コンテナの中で `command` を打つ。中身は引数に載せず、標準入力で渡す */
export async function execIn(deps: ExecDeps, sessionId: string, user: string, command: readonly string[], input: string, timeoutMs = SHORT_MS): Promise<CommandResult> {
  const id = await ownSessionId(deps, sessionId);
  return await hostOf(deps).run(["exec", "--interactive", "--user", user, id, ...command], timeoutMs, undefined, undefined, input);
}
export const placeFile = async (deps: DockerOperationDeps, sessionId: string, path: string, text: string, user = ROOT): Promise<CommandResult> => await execIn(deps, sessionId, user, fileCommand(path, text), text);

const PLACED_FILES: Readonly<Record<PlacedFile, string>> = {
  numbers: SESSION_NUMBERS_FILE,
  project: SESSION_PROJECT_FILE,
  members: "/opt/nd-session/members.json",
  language: SESSION_LANGUAGE_FILE,
  project_image: PROJECT_IMAGE_FILE,
  docker_problem: DOCKER_PROBLEM_FILE,
  features: SESSION_FEATURES_FILE,
};

type Placement = { readonly command: readonly string[]; readonly input: string };
const fileOf = (path: string, text: string): Placement => ({ command: fileCommand(path, text), input: text });
/** 手順書のプラグインを置き直す session.sh の手順。中身が空なら、前に置いたものを消すだけ */
const guidePlugin = (step: "mission-scenarios" | "session-skills", files: object): Placement => ({ command: [...SCRIPT, step], input: JSON.stringify(files) });
/** 置く手順書のファイル。フィーチャートグルで絞る手順書は、そのトグルが On のときだけ入れる */
const scenarioFilesFor = (isFeatureOn: (name: string) => boolean): Record<string, string> => {
  const hidden = missionScenarioList.flatMap(({ id, feature }) => (feature === null || isFeatureOn(feature) ? [] : [`skills/${id}/`]));
  return Object.fromEntries(Object.entries(missionScenarioFiles).filter(([path]) => !hidden.some((folder) => path.startsWith(folder))));
};
const BUNDLES: Readonly<Record<BundledFile, (parts: SessionOperationParts) => Placement | Promise<Placement>>> = {
  script: async ({ files }) => {
    const text = (await files())["session.sh"];
    return { command: scriptCommand(text), input: text };
  },
  clis_script: async ({ files }) => fileOf(CLIS_SCRIPT, (await files())["clis.sh"]),
  tmux_conf: async ({ files }) => fileOf(TMUX_CONF, (await files())["tmux.conf"]),
  runtime: async ({ bundlePath }) => fileOf(IMAGE_RUNTIME, await readFile(bundlePath, "utf8")),
  onboarding: () => fileOf(ONBOARDING_FILE, onboardingDefinitions()),
  approval_mode: () => ({ command: approvalFileCommand(APPROVAL_EVIDENCE_MODE.file, APPROVAL_EVIDENCE_MODE.text), input: APPROVAL_EVIDENCE_MODE.text }),
  mission_scenarios: ({ instructionParts }) => guidePlugin("mission-scenarios", scenarioFilesFor((name) => instructionParts().isScenarioFeatureOn?.(name) === true)),
  no_mission_scenarios: () => guidePlugin("mission-scenarios", {}),
  session_skills: () => guidePlugin("session-skills", sessionSkillFiles),
  no_session_skills: () => guidePlugin("session-skills", {}),
  no_managed_settings: () => fileOf(OLD_MANAGED_SETTINGS_FILE, ""),
};

/** `nd-doc` の入口。hook と同じ写しを先に使うので、nd ランタイムを更新すると、動いているコンテナでも新しい版になる。写しが動かなければ、イメージの版を使う（session.sh の `runtime`） */
const DOCUMENT_ENTRY_TEXT = `#!/bin/sh\nexec ${SCRIPT.join(" ")} runtime nd-doc "$@"`;
/** 共有文書の置き場と `nd-doc` の入口を置く。null なら消す */
async function placeSharedDocuments(deps: ExecDeps, sessionId: string, place: SharedDocumentPlace | null): Promise<CommandResult> {
  const text = place === null ? "" : JSON.stringify(place);
  const command = place === null ? ["rm", "-f", DOCUMENT_PLACE_FILE, DOCUMENT_ENTRY] : ["sh", ...placeDocumentsArgs(DOCUMENT_PLACE_FILE, text, DOCUMENT_ENTRY_TEXT)];
  return await execIn(deps, sessionId, ROOT, command, text);
}
/** 承認の証拠を置く。決めた操作には入れず、本体だけが、サービスから受けた答えで呼ぶ。置き場も root のものにするので、中の利用者は書くことも、消すことも、差し替えることもできない */
export async function placeApprovalFile(deps: ExecDeps, sessionId: string, evidence: ApprovalEvidence): Promise<CommandResult> {
  const text = `${JSON.stringify(evidence)}\n`;
  return await execIn(deps, sessionId, ROOT, approvalFileCommand(approvalEvidenceFile(evidence), text), text);
}
/** 中身を本体が持つものを置く */
export async function placeBundle(deps: DockerOperationDeps, sessionId: string, bundle: BundledFile): Promise<CommandResult> {
  const { command, input } = await BUNDLES[bundle](deps.sessionParts);
  return await execIn(deps, sessionId, ROOT, command, input);
}
export const updateClis = async (deps: DockerOperationDeps, sessionId: string, clis: readonly string[]): Promise<CommandResult> => await execIn(deps, sessionId, ROOT, ["bash", CLIS_SCRIPT, ...clis], "", CLI_UPDATE_MS);

/** プラグインの置き場を `plugins` にそろえる。取得はせず、消すだけ（session.sh の `plugins-keep`） */
const keepPlugins = async (deps: ExecDeps, sessionId: string, plugins: readonly SessionPlugin[] | "all" | "none"): Promise<CommandResult> =>
  await execIn(deps, sessionId, ROOT, [...SCRIPT, "plugins-keep"], JSON.stringify(typeof plugins === "string" ? plugins : Object.fromEntries(plugins.map((plugin) => [plugin.name, pluginMark(plugin)]))));
/**
 * 取得したプラグイン 1 つを置く（session.sh の `plugin-place`）。中身が選んだ SHA のものかは、手順が確かめる。
 * plugin.json を作るものは別名で打つ。コンテナの手順がまだ前の版なら、決まりに合わない中身（試し直さない）でなく、知らない手順として失敗し、後で試し直せる
 */
const placePlugin = async (deps: ExecDeps, sessionId: string, plugin: SessionPlugin, pack: string): Promise<CommandResult> => {
  const { name, path, commit_sha, manifest } = plugin;
  const step = manifest === undefined ? "plugin-place" : "plugin-place-listed";
  return await execIn(deps, sessionId, ROOT, [...SCRIPT, step, name, path, commit_sha, pluginMark(plugin), String(PLUGIN_BYTES_MAX), ...(manifest === undefined ? [] : [manifest])], pack, LONG_MS);
};

export const FILE_OPERATIONS = {
  session_file_place: async (deps, { session_id, file, text }) => await settled(async () => await placeFile(deps, session_id, PLACED_FILES[file], text)),
  session_bundle_place: async (deps, { session_id, bundle }) => await settled(async () => await placeBundle(deps, session_id, bundle)),
  session_plugins_keep: async (deps, { session_id, plugins }) => await settled(async () => await keepPlugins(deps, session_id, plugins)),
  session_plugin_place: async (deps, { session_id, plugin, pack }) => await settled(async () => await placePlugin(deps, session_id, plugin, pack)),
  session_documents_place: async (deps, { session_id, place }) => await settled(async () => await placeSharedDocuments(deps, session_id, place)),
  session_clis_update: async (deps, { session_id, clis }) => await settled(async () => await updateClis(deps, session_id, clis)),
} satisfies Partial<AreaOperations<"session_containers">>;
