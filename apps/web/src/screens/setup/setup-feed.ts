import { createContext, useEffect, useMemo, useState } from "react";
import { STATE_TARGET } from "../../app/device-copies.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import type { ListRow, RouteClient, RouteReply } from "../../app/operations.ts";
import type { NdfAuths } from "../me-ndf-auths.tsx";
import type { SessionFeed } from "../local/session-feed.ts";
import { useRememberedFlag, useRememberedText } from "../local/remembered-flag.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { type SetupProgress, setupActive, setupProgress, type StartKind } from "./setup-steps.ts";

// セットアップ（R18）のステップを決める値の読み出し。枠の一覧と同じく、ログインの間に 1 つだけ置き、左の列・最初のページ（R2）・R18 が同じ値を使う。
// チーム・マシン・セッションは枠が読んだものを使い、GitHub App の導入（持ち主のチームごと）と NDF の認証（自分のマシンごと）だけを R18 の操作で読む。
// 読むのは、セットアップの途中か R18 を開いている間だけにする。使い始めた人のフロントで、毎回の読み出しを増やさない

type TeamRow = Pick<ListRow<"teams.list">, "team_id" | "name" | "my_role">;
type InstallationRow = ListRow<"github_installations.list">;

export type SetupState = {
  // ステップの状態。分からなければ null
  progress: SetupProgress | null;
  // セットアップの途中か（左の列に残りを出し、R2 から R18 へ移す）
  active: boolean;
  // 設定のページから戻ったときなどに、導入と認証を読み直す
  reload: () => void;
  // 持ち主のチームに結んだ GitHub App の導入と、マシンごとの NDF の認証。最初のセッションのリポジトリと PC を決めるのに使う
  installations: readonly InstallationRow[];
  auths: ReadonlyMap<string, NdfAuths>;
  // ndf-home を作成のステップを済んだものにする（「GitHub で作る」か「あとで作る」を押した）
  passHome: () => void;
  // ビギナーモードの「GitHub のアカウントを用意」と「最初のリポジトリを作成」を、本人の印で済んだものにする
  passAccount: () => void;
  passRepository: () => void;
  // 始まりの選択で選んだもの。選んでいないか、トグル first_guide が Off なら null
  start: StartKind | null;
  chooseStart: (next: StartKind | null) => void;
};

/** @internal */
export const NO_SETUP: SetupState = { progress: null, active: false, reload: () => {}, installations: [], auths: new Map(), passHome: () => {}, passAccount: () => {}, passRepository: () => {}, start: null, chooseStart: () => {} };

// ndf-home を作成のステップを押した印。端末ごとの見え方だけの値で、秘密もリポジトリの名前も含まない
const HOME_PASSED_KEY = "nd-setup-home-passed";
// ビギナーモードの 2 つのステップの印。GitHub App を入れる前は GitHub を読めないので、本人が押したことで進む
const ACCOUNT_PASSED_KEY = "nd-setup-account-passed";
const REPOSITORY_PASSED_KEY = "nd-setup-repository-passed";

// 始まりの選択で選んだもの
const START_KEY = "nd-first-guide-start";

/** Ready が読んだセットアップの状態を、枠・R2・R18 へ渡す */
export const SetupContext = createContext<SetupState>(NO_SETUP);

/** 自分のセッションの数。一覧を読めていなければ null */
function sessionCountOf(feed: SessionFeed): number | null {
  return feed.kind === "ready" ? feed.rows.length + feed.containers.length : null;
}

// この端末でセットアップを一度終えた印。読み終わるまでは undefined。端末のデータを使わない端末では false
function useFinishedOnce(device: ScreenDevice | null, opening: boolean, sessions: number | null): boolean | undefined {
  const [read, setRead] = useState<{ device: ScreenDevice; done: boolean } | null>(null);
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(
      device.readSnapshot("setup-done", STATE_TARGET),
      (found) => setRead({ device, done: found.kind === "value" }),
      () => setRead({ device, done: false }),
    );
  }, [device]);
  // 自分のセッションを一度でも読めたら、終えた印を置く
  const seen = sessions !== null && sessions > 0;
  useEffect(() => {
    if (device !== null && seen && read?.device === device && !read.done) void device.remember("setup-done", { done: true });
  }, [device, seen, read]);
  if (seen) return true;
  if (device === null) return opening ? undefined : false;
  return read?.device === device ? read.done : undefined;
}

/** マシンごとの NDF の認証を読む。読めなかったマシンは入れない */
export async function readNdfAuths(client: { call(name: "ndf_auths.get", items: readonly [{ machine_id: string }]): Promise<RouteReply<"ndf_auths.get">> }, machineIds: readonly string[]): Promise<ReadonlyMap<string, NdfAuths>> {
  const pairs = await Promise.all(
    machineIds.map(async (machine_id) => {
      const reply = await client.call("ndf_auths.get", [{ machine_id }]);
      const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      return first?.ok === true ? ([[machine_id, first.item]] as const) : [];
    }),
  );
  return new Map(pairs.flat());
}

const idsOf = (key: string): string[] => (key === "" ? [] : key.split(","));

type SetupReadDeps = {
  client: RouteClient<"R18">;
  device: ScreenDevice | null;
  deviceOpening: boolean;
  online: boolean;
  feed: SessionFeed;
  teams: readonly TeamRow[] | null;
  // 今のルートを開いているか（R18）と、移るたびに変わる値。移るたびに読み直し、設定のページで済ませた分を反映する
  onSetup: boolean;
  location: string;
  // ビギナーモードか（進め方とトグルを合わせた結果）と、GitHub でサインインできるアカウントか
  beginner: boolean;
  githubSignIn: boolean;
  // 始まりの選択を出すか（トグル first_guide）
  startOn: boolean;
};

export function useSetupState({ client, device, deviceOpening, online, feed, teams, onSetup, location, beginner, githubSignIn, startOn }: SetupReadDeps): SetupState {
  const sessions = sessionCountOf(feed);
  const finishedOnce = useFinishedOnce(device, deviceOpening, sessions);
  const active = setupActive(sessions, finishedOnce);
  const reading = active || onSetup;
  const machines = feed.kind === "ready" ? feed.machines : null;
  const [installations, setInstallations] = useState<readonly InstallationRow[] | null>(null);
  const [auths, setAuths] = useState<ReadonlyMap<string, NdfAuths>>(new Map());
  const [asked, setAsked] = useState(0);
  const [homePassed, setHomePassed] = useRememberedFlag(HOME_PASSED_KEY);
  const [accountPassed, setAccountPassed] = useRememberedFlag(ACCOUNT_PASSED_KEY);
  const [repositoryPassed, setRepositoryPassed] = useRememberedFlag(REPOSITORY_PASSED_KEY);
  const [savedStart, chooseStart] = useRememberedText(START_KEY);
  const start = startOn && (savedStart === "existing" || savedStart === "new") ? savedStart : null;
  const account = githubSignIn || accountPassed;
  // 中身が同じなら読み直さないよう、ID を 1 つの文字列にまとめて比べる
  const ownedKey = teams === null ? null : teams.filter((t) => t.my_role === "owner").map((t) => t.team_id).join(",");
  const machineKey = (machines ?? []).map((m) => m.machine_id).join(",");
  useEffect(() => {
    if (!reading || !online || ownedKey === null) return;
    return untilCleanup(
      Promise.all(
        idsOf(ownedKey).map(async (team_id) => {
          const reply = await client.call("github_installations.list", [{ team_id }]);
          const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
          return first?.ok === true ? first.items : [];
        }),
      ),
      (lists) => setInstallations(lists.flat()),
      // 読めなければ、導入は無いものとして GitHub との接続を勧める
      () => setInstallations([]),
    );
  }, [client, reading, online, ownedKey, asked, location]);
  useEffect(() => {
    if (!reading || !online) return;
    return untilCleanup(readNdfAuths(client, idsOf(machineKey)), setAuths);
  }, [client, reading, online, machineKey, asked, location]);
  const progress = useMemo(
    () => (reading ? setupProgress({ teams, installations, machines, auths, sessions, homePassed, repositoryPassed, beginner: beginner ? { account } : null, start }) : null),
    [reading, teams, installations, machines, auths, sessions, homePassed, beginner, account, repositoryPassed, start],
  );
  return useMemo(
    () => ({
      progress,
      active,
      reload: () => setAsked((n) => n + 1),
      installations: installations ?? [],
      auths,
      passHome: () => setHomePassed(true),
      passAccount: () => setAccountPassed(true),
      passRepository: () => setRepositoryPassed(true),
      start,
      chooseStart,
    }),
    [progress, active, installations, auths, setHomePassed, setAccountPassed, setRepositoryPassed, start, chooseStart],
  );
}
