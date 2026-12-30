import type { LocalEnvReport } from "@nd-factory/contracts/machine-endpoint";

export type LocalEnvReports = ReturnType<typeof createReports>;

/** 知らせる状態と、送り終えたもの。変わった分だけを載せる */
export function createReports() {
  const latest = new Map<string, LocalEnvReport>();
  const sent = new Map<string, string>();
  /** すぐ知らせるもの。量と使った時刻だけの変化は、次のハートビートに載せる */
  const urgent = new Set<string>();
  const unsent = (): LocalEnvReport[] => [...latest.values()].filter((report) => sent.get(report.project_id) !== JSON.stringify(report));
  return {
    put: (report: LocalEnvReport): void => {
      const shape = ({ env }: LocalEnvReport): string => JSON.stringify(env === null ? null : { ...env, memory_mb: null, storage_mb: null, last_used_at: null });
      const before = latest.get(report.project_id);
      if (before === undefined || shape(before) !== shape(report)) urgent.add(report.project_id);
      latest.set(report.project_id, report);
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
