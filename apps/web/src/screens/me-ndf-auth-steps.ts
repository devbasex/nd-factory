import type { ListRow } from "../app/operations.ts";
import { isUnused, type Kind, type Login, type NdfAuths, OPEN_STATES } from "./me-ndf-auths.tsx";

// 足りない認証と、続けて許可（#895。account-auth.md の「決定 3: 続けて許可するページ」）の次の段を決める。
// どちらも、PC が最後に知らせた状態とログインから毎回求める。一覧と途中の位置は保存しない

/** 認証 1 つ。name は Claude アカウントの名前で、ほかの種類と、名前のまだ決まっていない必須の Claude アカウントでは null */
export type AuthTarget = { kind: Kind; name: string | null };
/** 足りない認証 1 つ。relogin はログインが切れたもの */
export type MissingAuth = AuthTarget & { relogin: boolean };
/** PC 1 台の認証。value は読めていなければ null、missing はその PC に足りない認証 */
export type MachineAuths = { machine: ListRow<"machines.list">; value: NdfAuths | null; missing: readonly MissingAuth[] };

/** PC がつながっているか。ログインは PC の中で行うので、つながっていなければ始められない */
export const connected = ({ machine }: Pick<MachineAuths, "machine">): boolean => machine.state === "online";

const has = (value: NdfAuths, state: "ready" | "relogin", { kind, name }: AuthTarget): boolean => value.statuses.some((s) => s.kind === kind && s.name === name && s.state === state);
const claudeNames = (value: NdfAuths, state: "ready" | "relogin"): string[] => value.statuses.flatMap((s) => (s.kind === "claude" && s.state === state && s.name !== null ? [s.name] : []));

/** ログインで登録する Claude アカウントの名前。API キーはフロントからログインしないので、ほかの PC にあっても求めない（#1238） */
const loginNames = (value: NdfAuths): string[] => value.statuses.flatMap((s) => (s.kind === "claude" && s.state === "ready" && s.name !== null && s.account?.kind !== "api_key" ? [s.name] : []));

/** 進んでいる Claude アカウントのログインの名前 */
const openClaudeNames = (value: NdfAuths): string[] => value.logins.flatMap((login) => (login.kind === "claude" && !login.removal && login.name !== null && OPEN_STATES.has(login.state) ? [login.name] : []));

/** その名前の Claude アカウントを、どれかの PC が持つか、ログインの途中か（#927） */
export const accountExists = (values: readonly NdfAuths[], name: string): boolean =>
  values.some((value) => value.statuses.some((s) => s.kind === "claude" && s.name === name) || openClaudeNames(value).includes(name));

/** 追加する Claude アカウントのうち、この PC でまだ済んでいない分（#927） */
export function accountToAdd(own: NdfAuths, name: string): MissingAuth[] {
  const target = { kind: "claude", name } as const;
  return has(own, "ready", target) || isUnused(own, target) ? [] : [{ ...target, relogin: false }];
}

/** 足りない認証に、このページで始めたが済んでいない Claude アカウントを足す。どの PC にもまだ無い名前は、失敗すると足りない認証から消えるため（#927） */
export function withTried(missing: readonly MissingAuth[], own: NdfAuths, tried: readonly AuthTarget[]): readonly MissingAuth[] {
  const names = new Set(tried.flatMap((login) => (login.kind === "claude" && login.name !== null && !missing.some((auth) => matchesTarget(auth, login)) ? [login.name] : [])));
  return names.size === 0 ? missing : [...missing, ...[...names].flatMap((name) => accountToAdd(own, name))];
}

/** own の PC に足りない認証を、許可を進める順（GitHub・Claude アカウント・Codex・Kiro）に返す。others は本人のほかの PC。「この PC では使わない」にした認証は数えない */
export function missingAuths(own: NdfAuths, others: readonly NdfAuths[]): MissingAuth[] {
  // 必須の GitHub はいつも求め、任意のものは、ほかの PC で設定済みか、この PC でログインが切れたものだけを求める
  const single = (kind: Kind, required: boolean): MissingAuth[] => {
    const target = { kind, name: null };
    const relogin = has(own, "relogin", target);
    const wanted = required || relogin || others.some((other) => has(other, "ready", target));
    return wanted && !has(own, "ready", target) && !isUnused(own, target) ? [{ ...target, relogin }] : [];
  };
  const ready = claudeNames(own, "ready");
  const expired = claudeNames(own, "relogin");
  // 進んでいるログインも求める。追加の 1 台目の途中で読み直しても、続きへ戻れるようにする（#927）
  const names = [...new Set([...expired, ...openClaudeNames(own), ...others.flatMap(loginNames)])].filter((name) => !ready.includes(name) && !isUnused(own, { kind: "claude", name }));
  const claude: MissingAuth[] = names.map((name) => ({ kind: "claude", name, relogin: expired.includes(name) }));
  // Claude アカウントは 1 件以上が必須。比べる PC にも無ければ、名前を入力してもらう
  if (claude.length === 0 && ready.length === 0) claude.push({ kind: "claude", name: null, relogin: false });
  return [...single("github", true), ...claude, ...single("codex", false), ...single("kiro", false)];
}

/** 名前の決まっていない Claude アカウントには、どの名前のログインも当たる */
export const matchesTarget = (target: AuthTarget, login: AuthTarget): boolean => target.kind === login.kind && (target.name === null || target.name === login.name);

/** ページを開いている間だけの進み。読み直すと消え、足りない認証とログインから決め直す */
export type SetupRun = {
  // 次を自動で始めるか。「続けて許可」を押すか、進んでいるログインを見つけると真になる
  running: boolean;
  // 始めたか、進んでいるのを見たログイン。同じ認証を自動では 2 度始めない
  tried: readonly AuthTarget[];
  skipped: readonly AuthTarget[];
};

/**
 * 続けて許可の今の段。login は進んでいるログイン、stopped は失敗か期限切れで止まったもの、name は Claude アカウントの名前の入力待ち、
 * start は次に始めるもの、idle は押すのを待つ、finished は残りが無いか、すべて飛ばした
 */
export type SetupStep =
  | { kind: "login"; login: Login }
  | { kind: "stopped"; target: AuthTarget; login: Login }
  | { kind: "name" | "start" | "idle"; target: AuthTarget }
  | { kind: "finished" };

export function setupStep(missing: readonly MissingAuth[], value: NdfAuths, run: SetupRun): SetupStep {
  const started = value.logins.filter((login) => !login.removal);
  // 前のログインが済むまで、次を始めない
  const open = started.find((login) => OPEN_STATES.has(login.state));
  if (open !== undefined) return { kind: "login", login: open };
  // 使わないにした認証の、前のログインと進みは見ない。名前の決まっていない Claude アカウントは、どの名前にも当たるため
  const inUse = (auth: AuthTarget): boolean => !isUnused(value, auth);
  const target = missing.find((auth) => !run.skipped.filter(inUse).some((skipped) => matchesTarget(auth, skipped)));
  if (target === undefined) return { kind: "finished" };
  const tried = run.tried.filter(inUse).some((login) => matchesTarget(target, login));
  // ログインは新しい順に届く
  const last = started.filter(inUse).find((login) => matchesTarget(target, login));
  // 続けて許可を押した後は、押す前の失敗では止まらない
  if (last?.state === "failed" && (tried || !run.running)) return { kind: "stopped", target, login: last };
  if (!run.running || tried) return { kind: "idle", target };
  return { kind: target.kind === "claude" && target.name === null ? "name" : "start", target };
}
