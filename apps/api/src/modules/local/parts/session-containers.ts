import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { containersHeartbeat, firstMessagesHeartbeat, queueOrderResults, queueOrdersWanted, queuesHeartbeat, readableSessions, freedResumes, restedResumes, type SecretsGivenNotice, sessionContainersHandlers, sessionDocumentPlaces, sessionInstructions, sessionNumberLists, sessionPlugins, sessionProjects, sessionReportsCreate, sessionSecretsWanted, sessionsResume } from "../containers.ts";
import type { LocalDeps } from "../deps.ts";
import { restartEndedTalk, wantedResumes } from "../session-containers/message-resumes.ts";
import { frontStates } from "../front-states.ts";
import { sessionMembers } from "../session-members.ts";
import type { AskAudit } from "../queue-asks.ts";
import { queueRunViewed } from "../queue-views.ts";

type MachineRoutes = {
  // セッションのコンテナとキュー（session-containers/）。この 5 つは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly containersHeartbeat: (db: Db, owned: Parameters<typeof containersHeartbeat>[1], sessions: Parameters<typeof containersHeartbeat>[2], nowMs: number, resumeWanted?: () => Promise<boolean>) => Promise<boolean>;
  // 満杯で Docker が止まる前に動いていたセッションの再開（#1762）。containersHeartbeat の後に呼び、行ごとに自分で書く
  readonly freedResumes: (ctx: Parameters<typeof freedResumes>[1], ident: Parameters<typeof freedResumes>[2]) => ReturnType<typeof freedResumes>;
  readonly sessionsResume: (ctx: Parameters<typeof sessionsResume>[1], ident: Parameters<typeof sessionsResume>[2], sessionIds: readonly string[]) => ReturnType<typeof sessionsResume>;
  // 休ませた PC を戻したときの、止めたセッションの再開（pc-stop.md の「戻す」）
  readonly restedResumes: typeof restedResumes;
  // 人の文か回答が再開を求めたセッションの再開（#3599・#3834）。止まった知らせ・Claude Code が終わった知らせを行に書いた後に呼び（ハートビートでは containersHeartbeat が、印のあるときだけ呼ぶ）、行ごとに自分で書く
  readonly wantedResumes: (ctx: Parameters<typeof wantedResumes>[1], ident: Parameters<typeof wantedResumes>[2], isActual: boolean, audit?: AskAudit) => ReturnType<typeof wantedResumes>;
  // 照らし（#3992）が頼む会話が終わっているときの、会話の始め直し。自分で書く
  readonly restartEndedTalk: (ctx: Parameters<typeof restartEndedTalk>[1], ident: Parameters<typeof restartEndedTalk>[2], sessionId: string) => ReturnType<typeof restartEndedTalk>;
  readonly queuesHeartbeat: typeof queuesHeartbeat;
  // 始めるときに添えた最初の文を、始めた会話へ送る。containersHeartbeat の後に呼び、行ごとに自分で書く
  readonly firstMessagesHeartbeat: typeof firstMessagesHeartbeat;
  // 読むだけ
  readonly sessionDocumentPlaces: typeof sessionDocumentPlaces;
  readonly sessionNumberLists: typeof sessionNumberLists;
  readonly sessionProjects: typeof sessionProjects;
  readonly readableSessions: typeof readableSessions;
  readonly sessionPlugins: typeof sessionPlugins;
  readonly sessionMembers: typeof sessionMembers;
  readonly sessionSecretsWanted: typeof sessionSecretsWanted;
  readonly sessionInstructions: typeof sessionInstructions;
  // notice があれば、後から渡したシークレットを置けた知らせで、会話へ知らせる。log には、再起動が再開まで進まずに終わった理由を残す
  readonly sessionReportsCreate: (db: Db, machineId: Id<"mch">, reports: readonly SessionReport[], nowMs: number, notice?: SecretsGivenNotice, log?: Logger) => Promise<("recorded" | "closed")[]>;
  // 順番待ちの並び順の指示（#1580）。渡すのは読むだけ。結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly queueOrdersWanted: typeof queueOrdersWanted;
  readonly queueOrderResults: typeof queueOrderResults;
  // 進捗のページで詳細を開いている実行（queue-views.ts）。読むだけ
  readonly queueRunViewed: typeof queueRunViewed;
  // 照らし（#3990）の、セッションと会話の状態・計画と実行の側の読み手。読むだけ
  readonly frontStates: typeof frontStates;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  containersHeartbeat: (db, ident, sessions, nowMs, resumeWanted) => containersHeartbeat(db, ident, sessions, nowMs, deps.editors, deps.carries, resumeWanted),
  freedResumes: (ctx, ident) => freedResumes(deps, ctx, ident),
  sessionsResume: (ctx, ident, sessionIds) => sessionsResume(deps, ctx, ident, sessionIds),
  restedResumes: (db, machine, mark, nowMs) => restedResumes(db, machine, mark, nowMs, deps.carries),
  wantedResumes: (ctx, ident, isActual, audit) => wantedResumes(deps, ctx, ident, isActual, audit),
  restartEndedTalk: (ctx, ident, sessionId) => restartEndedTalk(deps, ctx, ident, sessionId),
  queuesHeartbeat,
  firstMessagesHeartbeat,
  sessionDocumentPlaces,
  sessionNumberLists,
  sessionProjects,
  readableSessions,
  sessionPlugins,
  sessionMembers,
  sessionSecretsWanted,
  sessionInstructions,
  sessionReportsCreate: (db, machineId, reports, nowMs, notice, log) => sessionReportsCreate(db, machineId, reports, nowMs, deps.editors, notice, log, deps.stableReads),
  queueOrdersWanted,
  queueOrderResults,
  queueRunViewed,
  frontStates,
});

export const handlers = (deps: LocalDeps) => sessionContainersHandlers(deps);

export const TARGETLESS_OPERATIONS = ["session_containers.list", "session_containers.create", "session_containers.stop", "session_containers.resume", "session_containers.restart", "session_containers.pause", "session_containers.unpause", "session_containers.delete", "session_queues.list", "session_secrets.give", "session_runs.continue", "session_runs.dismiss", "session_queue_items.dismiss", "session_queue_order.update", "consultations.create", "consultations.push", "consultations.hand"] as const;
