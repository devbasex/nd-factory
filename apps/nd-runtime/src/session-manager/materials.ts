import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { OneOffTask } from "@nd-factory/contracts/runtime-channel/session-containers";
import { exitCodeOf, SCRIPT, SHORT_MS, Superseded } from "../session-containers.ts";
import { type ManagerDeps, script, type SessionHost } from "./host.ts";

// 相談の材料の受け渡し（docs/nd-factory/mission-work.md の「相談のコンテナ」、work-repository.md の「材料を足す」）

/** 相談の材料に入れる、閉じた Issue の日数（work-repository.md の「材料を足す」） */
const MATERIAL_CLOSED_DAYS = 30;

/** 相談の材料 */
export function createMaterials(deps: ManagerDeps, { operate, mustOperate }: SessionHost) {
  const { docker, signal, now } = deps;

  /**
   * GitHub から読んだ材料を、受け渡しのボリュームで相談の作業場所へ渡す。GitHub のログインを渡す一時のコンテナには、相談の作業場所をマウントしない。
   * 作業場所をマウントする一時のコンテナは、ログインもネットワークも持たない
   */
  const withExchange = async <T>({ session_id }: SessionInstruction, work: () => Promise<T>): Promise<T> => {
    const clear = async (): Promise<void> => void (await mustOperate("container_failed", { name: "session_volume_remove", session_id, volume: "exchange" }));
    await clear();
    await mustOperate("container_failed", { name: "exchange_volume_create", session_id });
    try {
      return await work();
    } finally {
      await clear().catch(() => undefined);
    }
  };

  /**
   * 人が選んだプロジェクトの材料の写しを、相談の作業場所の外（clone の外）に置き換える（work-repository.md の「材料を足す」）。始めるたびと再開するたびに読み直し、
   * 渡されなかったプロジェクト（選ばなくなったか、見えなくなったもの）の写しは消す。読めなかったリポジトリを返し、そのリポジトリの写しが無くても始める
   */
  const copyMaterials = async (i: SessionInstruction): Promise<string[]> => {
    const { session_id } = i;
    const step = async (task: OneOffTask): Promise<string> => await script(await operate({ name: "one_off_run", task }), "clone_failed");
    const materials = i.materials ?? [];
    const since = new Date(now() - MATERIAL_CLOSED_DAYS * 86_400_000).toISOString().slice(0, 10);
    const unread: string[] = [];
    let failed: unknown;
    for (const { project_id, repositories } of materials) {
      for (const r of repositories) {
        await step({ kind: "consult_material", session_id, project_id, repository: r.github_repo, primary: r.primary, branch: r.branch, since, doc_paths: r.doc_paths }).catch((error: unknown) => {
          if (error instanceof Superseded) throw error;
          failed = error;
          unread.push(`${project_id}/${r.github_repo}`);
        });
      }
    }
    // 消せなければ始めない。見えなくなったプロジェクトの写しを、AI に読ませない
    await step({ kind: "consult_materials", session_id, project_ids: materials.map((m) => m.project_id) });
    if (unread.length > 0) deps.onProblem("consultation_material_not_read", { session_id, ...exitCodeOf(failed) });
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
    if (noted?.code !== 0) deps.onProblem("consultation_materials_not_noted", { session_id: i.session_id, ...exitCodeOf(noted) });
  };

  return { withExchange, copyMaterials, noteMaterials };
}
export type Materials = ReturnType<typeof createMaterials>;
