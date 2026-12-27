import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { SessionProblemCode } from "@nd-factory/contracts/rows/local";
import { authMounts, LONG_MS, SCRIPT, sessionNames, SHORT_MS, Superseded, volume, WORK } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";

// 相談の材料の受け渡し（docs/nd-factory/mission-work.md の「相談のコンテナ」、work-repository.md の「材料を足す」）

/** 相談のリポジトリの受け渡しのボリュームを、一時のコンテナの中でマウントする場所 */
export const EXCHANGE = "/nd-exchange";
/** 相談の材料に入れる、閉じた Issue の日数（work-repository.md の「材料を足す」） */
const MATERIAL_CLOSED_DAYS = 30;

/** 相談の受け渡しの一時のコンテナで、session.sh の手順を 1 つ打つ */
type ExchangeStep = (command: readonly string[], otherwise: SessionProblemCode) => Promise<string>;

/** 相談の材料 */
export function createMaterials(deps: ManagerDeps, { must, launch, inspect, ensureVolume, oneOff }: SessionHost) {
  const { docker, machineId, signal, now } = deps;

  /**
   * GitHub から読んだ材料を、受け渡しのボリュームで相談の作業場所へ渡す。GitHub のログインを渡す一時のコンテナには、相談の作業場所をマウントしない。
   * 作業場所をマウントする一時のコンテナは、ログインもネットワークも持たない
   */
  const withExchange = async <T>(i: SessionInstruction, tag: string, work: (steps: { github: ExchangeStep; workplace: ExchangeStep }) => Promise<T>): Promise<T> => {
    const names = sessionNames(i.session_id, machineId);
    const clear = async (): Promise<void> => {
      if ((await inspect("volume", names.exchange, i.session_id)) !== null) await must("container_failed", ["volume", "rm", names.exchange]);
    };
    await clear();
    await ensureVolume(names.exchange, i.session_id);
    const step = async (mounts: readonly string[], command: readonly string[], otherwise: SessionProblemCode): Promise<string> => await script(await launch(oneOff(tag, ["--cap-drop", "ALL", ...volume(names.exchange, EXCHANGE), ...mounts], command), LONG_MS), otherwise);
    try {
      return await work({
        github: async (command, otherwise) => await step(authMounts(names.auth, ["gh"]), command, otherwise),
        workplace: async (command, otherwise) => await step(["--network", "none", ...volume(names.work, WORK)], command, otherwise),
      });
    } finally {
      await clear().catch(() => undefined);
    }
  };

  /**
   * 人が選んだプロジェクトの材料の写しを、相談の作業場所の外（clone の外）に置き換える（work-repository.md の「材料を足す」）。始めるたびと再開するたびに読み直し、
   * 渡されなかったプロジェクト（選ばなくなったか、見えなくなったもの）の写しは消す。読めなかったリポジトリを返し、そのリポジトリの写しが無くても始める
   */
  const copyMaterials = async (i: SessionInstruction, github: ExchangeStep, workplace: ExchangeStep): Promise<string[]> => {
    const materials = i.materials ?? [];
    const since = new Date(now() - MATERIAL_CLOSED_DAYS * 86_400_000).toISOString().slice(0, 10);
    const unread: string[] = [];
    for (const { project_id, repositories } of materials) {
      for (const r of repositories) {
        await github(["consult-material", project_id, r.github_repo, r.primary ? "yes" : "no", r.branch ?? "", since, ...r.doc_paths], "clone_failed").catch((error: unknown) => {
          if (error instanceof Superseded) throw error;
          unread.push(`${project_id}/${r.github_repo}`);
        });
      }
    }
    // 消せなければ始めない。見えなくなったプロジェクトの写しを、AI に読ませない
    await workplace(["consult-materials", ...materials.map((m) => m.project_id)], "clone_failed");
    if (unread.length > 0) deps.onProblem("consultation_material_not_read");
    return unread;
  };

  /** 写しに、いつ読んだか・進み・入れなかった件数の案内を、会話の利用者の権限で書く。本文は引数に載せず、標準入力で渡す。書けなくても始める */
  const noteMaterials = async (i: SessionInstruction, container: string, unread: readonly string[]): Promise<void> => {
    const materials = i.materials ?? [];
    if (materials.length === 0) return;
    const projects = materials.map(({ project_id, name, repositories, progress }) => ({ project_id, name, repositories: repositories.map((r) => r.github_repo), progress, unread: repositories.map((r) => r.github_repo).filter((repo) => unread.includes(`${project_id}/${repo}`)) }));
    const input = JSON.stringify({ read_at: new Date(now()).toISOString(), projects });
    const noted = await docker(["exec", "--interactive", container, ...SCRIPT, "consult-notes"], { input, timeoutMs: SHORT_MS, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
    if (signal?.aborted === true) throw new Superseded();
    if (noted?.code !== 0) deps.onProblem("consultation_materials_not_noted");
  };

  return { withExchange, copyMaterials, noteMaterials };
}
export type Materials = ReturnType<typeof createMaterials>;
