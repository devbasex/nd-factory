import { SHARED_DOCUMENTS } from "@nd-factory/contracts/operations";
import { parseShortSessionId, shortSessionId } from "@nd-factory/contracts/rows/local";
import { generatePath } from "react-router";
import type { I18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { documentsPath, routePath, titleKeyOf } from "../../routes/route-table.ts";
import { byNameOrder } from "../local/group-sessions.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { inTeam } from "../local/session-list.ts";
import { sessionPath, STATE_BADGES } from "../local/session-nav.tsx";
import { itemServed } from "../settings/served-items.ts";

// 検索・コマンドの候補と絞り込みの決め方（docs/nd-factory/detail/web-foundation.md の「検索・コマンド」）。
// 枠が読み終えた値か、端末の写しだけから作り、探すたびに API へ送らない

/** 候補の種類。並べる順 */
const KINDS = ["session", "project", "setting", "action"] as const;
type CandidateKind = (typeof KINDS)[number];

export type Candidate = {
  id: string;
  kind: CandidateKind;
  label: string;
  // 見分けるために添える値（状態・マシン・チームなど）
  detail: string;
  // セッションの短いセッション ID の番号。付いていないセッションとほかの候補には無い
  shortId?: number;
  // 移る先の URL か、その場で開くもの・切り替えるもの。teamList は、そのチームのセッションの一覧
  go: { to: string } | { open: "newSession" } | { teamList: string } | { toggle: "side" } | { layout: "reset" };
};

type Team = { team_id: string; name: string };

export type CandidateSource = {
  feed: Pick<SessionFeed, "rows" | "teams" | "projects">;
  // 選んでいるチーム。null は「すべてのチーム」
  teamId: string | null;
  // 持ち主のチーム
  owned: readonly Team[];
  // 左ペインを開いているか。横に並べない幅では null で、開閉の操作を出さない
  sideOpen: boolean | null;
  // 会話へ移るときに残す URL の後ろの値
  search: string;
  // パネルの配置を描いているか（1024 px 以上）。偽の間は「初めの配置に戻す」を出さない
  layout?: boolean;
};

const servedOnly = (items: readonly { id: string; title: MessageKey }[]) => items.filter(({ id }) => itemServed(id));

/** 設定の「アカウント」（R14）の項目。id は ?item= の値 */
const ME_ITEMS = servedOnly([
  { id: "profile", title: "settings.me.profile" },
  { id: "logins", title: "settings.me.logins" },
  { id: "notifications", title: "settings.me.notifications" },
  { id: "secrets", title: "settings.secrets.title" },
  { id: "delegations", title: "settings.me.delegations" },
  { id: "teams", title: "settings.me.teams" },
  { id: "work", title: "settings.me.work" },
]);

/** 設定の「チーム」（R9）の項目。メンバーにも見られる項目だけを出すので、どのチームにも出す */
const TEAM_ITEMS = servedOnly([
  { id: "name", title: "settings.team.name" },
  { id: "members", title: "settings.team.members" },
  { id: "github", title: "settings.team.github" },
  { id: "projects", title: "settings.team.projects" },
  { id: "secrets", title: "settings.secrets.title" },
  { id: "usage", title: "settings.team.usage" },
  { id: "audit", title: "settings.team.audit" },
]);

const withQuery = (path: string, query: Readonly<Record<string, string>>): string => `${path}?${new URLSearchParams(query)}`;

const join = (parts: readonly (string | null)[]): string => parts.filter((part) => part !== null && part !== "").join(" ・ ");

/** 選んだチームの候補のすべて。席の無いチームのプロジェクトと設定は入れず、チームの分からない会話は「すべてのチーム」のときだけ入れる */
export function candidatesOf({ feed, teamId, owned, sideOpen, search, layout = false }: CandidateSource, { t, locale, timeZone }: Pick<I18n, "t" | "locale" | "timeZone">): readonly Candidate[] {
  const chosen = (id: string | null) => teamId === null || id === teamId;
  const teams = [...(feed.teams ?? [])].filter((team) => chosen(team.team_id)).sort(byNameOrder);
  const teamNames = new Map(teams.map((team) => [team.team_id, team.name]));
  const ownedIds = new Set(owned.map((team) => team.team_id));
  const projects = feed.projects
    .flatMap(({ project_id, team_id, name }) => (name !== undefined && teamNames.has(team_id) ? [{ project_id, team_id, name }] : []))
    .sort(byNameOrder);

  const sessions = inTeam(feed.rows, teamId).map((session): Candidate => {
    const shortId = session.container?.short_id ?? null;
    return {
      id: `session:${session.key}`,
      kind: "session",
      label: session.nameIsStartedAt ? formatDateTime(session.name, { locale, timeZone }) : session.name,
      detail: join([shortId === null ? null : shortSessionId(shortId), t(STATE_BADGES[session.state].labelKey), session.machine.name, session.row.place?.name ?? null, session.folder, session.branch, teamNames.get(session.teamId ?? "") ?? null]),
      ...(shortId === null ? {} : { shortId }),
      go: { to: `${sessionPath(session.row)}${search}` },
    };
  });

  const me = routePath("R14");
  const meTitle = t(titleKeyOf("R14"));
  const teamPath = (id: string) => generatePath(routePath("R9"), { teamId: id });
  const setting = (to: string, label: string, detail: string): Candidate => ({ id: `setting:${to}`, kind: "setting", label, detail, go: { to } });
  return [
    ...sessions,
    ...projects.map(
      ({ project_id, team_id, name }): Candidate => ({
        id: `project:${project_id}`,
        kind: "project",
        label: name,
        detail: teamNames.get(team_id) ?? "",
        go: { teamList: team_id },
      }),
    ),
    ...projects.flatMap(({ project_id, team_id, name }): Candidate[] => [
      { id: `documents:${project_id}`, kind: "project", label: t("frame.search.documents", { project: name }), detail: teamNames.get(team_id) ?? "", go: { to: documentsPath(project_id, {}) } },
      { id: `shared-documents:${project_id}`, kind: "project", label: t("frame.search.sharedDocuments", { project: name }), detail: teamNames.get(team_id) ?? "", go: { to: documentsPath(project_id, { repo: SHARED_DOCUMENTS }) } },
    ]),
    setting(me, meTitle, ""),
    ...ME_ITEMS.map(({ id, title }) => setting(withQuery(me, { item: id }), t(title), meTitle)),
    setting(routePath("R19"), t(titleKeyOf("R19")), ""),
    setting(routePath("R23"), t(titleKeyOf("R23")), ""),
    ...teams.flatMap((team) => [
      setting(teamPath(team.team_id), t(titleKeyOf("R9")), team.name),
      ...TEAM_ITEMS.map(({ id, title }) => setting(withQuery(teamPath(team.team_id), { item: id }), t(title), team.name)),
    ]),
    ...projects
      .filter(({ team_id }) => ownedIds.has(team_id))
      .map(({ project_id, team_id, name }) => setting(withQuery(teamPath(team_id), { item: "projects", project: project_id }), t("routes.projectSettings.title"), name)),
    { id: "action:new-session", kind: "action", label: t("local.list.new.action"), detail: "", go: { open: "newSession" } },
    ...teams
      .filter((team) => ownedIds.has(team.team_id))
      .map(
        (team): Candidate => ({
          id: `action:create-project/${team.team_id}`,
          kind: "action",
          label: t("frame.teams.createProject", { team: team.name }),
          detail: "",
          go: { to: withQuery(teamPath(team.team_id), { item: "projects", new: "1" }) },
        }),
      ),
    { id: "action:approvals", kind: "action", label: t("nav.waitingList"), detail: "", go: { to: routePath("R16") } },
    { id: "action:past-sessions", kind: "action", label: t(titleKeyOf("R25")), detail: "", go: { to: routePath("R25") } },
    ...(sideOpen === null ? [] : [{ id: "action:toggle-side", kind: "action", label: t(sideOpen ? "frame.side.close" : "frame.side.open"), detail: "", go: { toggle: "side" } } satisfies Candidate]),
    ...(layout ? [{ id: "action:reset-layout", kind: "action", label: t("frame.panels.reset"), detail: "", go: { layout: "reset" } } satisfies Candidate] : []),
  ];
}

/** 1 つの種類に出す候補の上限。1 つの種類が多くても、ほかの種類が見えるようにする */
export const MAX_PER_KIND = 8;

// 全角と半角、大文字と小文字を分けない
const fold = (text: string): string => text.normalize("NFKC").toLowerCase();

const wordsOf = (query: string): readonly string[] => fold(query).split(/\s+/).filter((word) => word !== "");

/** 空白で区切った語を、すべて含むか */
export const includesWords = (text: string, query: string): boolean => wordsOf(query).every((word) => fold(text).includes(word));

export type Found = { groups: readonly { kind: CandidateKind; items: readonly Candidate[] }[]; total: number; truncated: boolean };

/**
 * 空白で区切った語をすべて含む候補。短いセッション ID（S12）だけを入れたら、そのセッションを先頭に出す。
 * 次に、名前に当たるものを、添えた値だけに当たるものより先に出す
 */
export function findCandidates(candidates: readonly Candidate[], query: string): Found {
  const shortId = parseShortSessionId(fold(query));
  const exact = (candidate: Candidate) => shortId !== null && candidate.shortId === shortId;
  const inLabel = (candidate: Candidate) => includesWords(candidate.label, query);
  const hits = candidates.filter((candidate) => includesWords(`${candidate.label}\n${candidate.detail}`, query));
  const rest = hits.filter((hit) => !exact(hit));
  const ordered = [...hits.filter(exact), ...rest.filter(inLabel), ...rest.filter((hit) => !inLabel(hit))];
  const all = KINDS.map((kind) => ({ kind, items: ordered.filter((hit) => hit.kind === kind) })).filter(({ items }) => items.length > 0);
  return {
    groups: all.map(({ kind, items }) => ({ kind, items: items.slice(0, MAX_PER_KIND) })),
    total: hits.length,
    truncated: all.some(({ items }) => items.length > MAX_PER_KIND),
  };
}
