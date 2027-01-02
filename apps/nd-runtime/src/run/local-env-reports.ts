import type { LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";

export type LocalEnvReports = ReturnType<typeof createReports>;

/** 知らせる状態と、送り終えたもの。変わった分だけを載せる */
export function createReports() {
  const latest = new Map<string, LocalEnvReport>();
  const sent = new Map<string, string>();
  /** すぐ知らせるもの。量と使った時刻だけの変化は、次のハートビートに載せる */
  const urgent = new Set<string>();
  /** 受付に最後に届いた番号 */
  const openedNumbers = new Map<string, string>();
  const unsent = (): LocalEnvReport[] => [...latest.values()].filter((report) => sent.get(report.project_id) !== JSON.stringify(report));
  const put = ({ project_id, env }: LocalEnvReport): void => {
    const number = openedNumbers.get(project_id);
    const report: LocalEnvReport = { project_id, env: env === null || number === undefined ? env : { ...env, opened_number: number } };
    const shape = ({ env: shown }: LocalEnvReport): string => JSON.stringify(shown === null ? null : { ...shown, memory_mb: null, storage_mb: null, last_used_at: null });
    const before = latest.get(project_id);
    if (before === undefined || shape(before) !== shape(report)) urgent.add(project_id);
    latest.set(project_id, report);
  };
  return {
    put,
    /** 受付に番号が届いた。状態の読み直しを待たずに、前に知らせた状態へ添えて、すぐ知らせる */
    opened: (projectId: string, number: string): void => {
      openedNumbers.set(projectId, number);
      const report = latest.get(projectId);
      if (report !== undefined) put(report);
    },
    unsent,
    /** 在ると知らせたか、知らせるところか */
    isShown: (projectId: string): boolean => (latest.get(projectId)?.env ?? null) !== null,
    isUrgent: (): boolean => urgent.size > 0,
    delivered: (reports: readonly LocalEnvReport[]): void => {
      for (const report of reports) {
        const text = JSON.stringify(report);
        sent.set(report.project_id, text);
        if (JSON.stringify(latest.get(report.project_id)) !== text) continue;
        urgent.delete(report.project_id);
        if (report.env !== null) continue;
        latest.delete(report.project_id);
        openedNumbers.delete(report.project_id);
        sent.delete(report.project_id);
      }
    },
    /** 送り終えたことを忘れ、すべてを送り直す */
    resend: (): void => {
      sent.clear();
      for (const projectId of latest.keys()) urgent.add(projectId);
    },
  };
}
