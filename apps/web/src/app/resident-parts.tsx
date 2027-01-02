import { lazy, type ReactNode, Suspense, useContext, useEffect, useMemo, useState } from "react";
import { ContextExtensionMessages } from "../screens/local/context-extension.tsx";
import { type SessionFeed, SessionFeedContext, useSessionFeed } from "../screens/local/session-feed.ts";
import { useTerminalKeeper } from "../screens/local/terminal-keeper.ts";
import { SessionCleanupContext, useSessionCleanup } from "../screens/local/session-cleanup.tsx";
import { StatusSourceContext, useForgetRemovedStatuses } from "../screens/status/status-source.ts";
import { PhoneCheck } from "../screens/phone-check.tsx";
import type { PhoneAsk } from "../screens/shared/phone-check-state.ts";
import { ThemeProvider } from "../screens/frame/theme-choice.tsx";
import { browserEnvironment } from "./browser-environment.ts";
import { routeClientOf } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import type { FrameSource } from "./frame-data.ts";
import { selfIdOf } from "./route-screen.tsx";
import { useScreenIo } from "./screen-io.ts";

// ログインの間に 1 つだけ置き、ページを移っても続く部品

// 別の端末から選べるように、この Chrome でフロントを開いていることを知らせる。フィーチャートグル local_browser が On の人だけが読み込む
const BrowserPresence = lazy(async () => ({ default: (await import("../screens/local/browser-presence.tsx")).BrowserPresence }));

// 枠の一覧と帯の読み出し。サインインのページを開いている間は置かず、読まない
export function SessionFeedReader({ deps, state, source, online, followsMoves, hasConnectors, onFeed }: { deps: AppDeps; state: ReadyState; source: FrameSource; online: boolean; followsMoves: boolean; hasConnectors: boolean; onFeed: (feed: SessionFeed) => void }) {
  const [client] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  const feed = useSessionFeed({ client, io, online, teams: source.teams, projects: source.projects, failed: source.failed === true, followsMoves, hasConnectors });
  useEffect(() => onFeed(feed), [feed, onFeed]);
  return null;
}

// 開いているターミナル。見えていないタブも、読み込み直した後に続きから使えるようにつないでおく。会話のルート（R17）の操作で開く
export function TerminalKeeper({ deps, state, online }: { deps: AppDeps; state: ReadyState; online: boolean }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  useTerminalKeeper({ client, owner: selfIdOf(state), online });
  return null;
}

// 会話の量の上限の延長の問いと結果。ページを移っても押した答えの結果を出すよう、ログインの間に 1 つだけ置く
export function ContextExtension({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [client] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return <ContextExtensionMessages feed={useContext(SessionFeedContext)} client={client} io={io} />;
}

// スマートフォンの確かめのページ。どのページの上にも出し、下のページの書きかけを残すよう、ログインの間に 1 つだけ置く。PC では答えさせないので出さない
export function PhoneCheckPage({ deps, state, online, ask }: { deps: AppDeps; state: ReadyState; online: boolean; ask: PhoneAsk | null }) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return browserEnvironment().device === "pc" ? null : <PhoneCheck client={client} io={io} online={online} ask={ask} />;
}

// 接続専用のページ（R29）と同じ操作を使うので、R29 のクライアントで送る。つないだ接続は、ページを移っても続く
export function ChromePresence({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [client] = useState(() => routeClientOf("R29", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return (
    <Suspense fallback={null}>
      <BrowserPresence client={client} io={io} />
    </Suspense>
  );
}

// 配色テーマの保存の口。ページを移っても保存が続くよう、ログインの間に 1 つだけ置く。users.update は設定（R14）の操作なので、R14 のクライアントで送る
export function ThemeSaver({ deps, state, children }: { deps: AppDeps; state: ReadyState; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return <ThemeProvider client={client} io={io}>{children}</ThemeProvider>;
}

// 空のセッションの片付け。ページを移っても続くよう、ログインの間に 1 つだけ置く
export function SessionCleanupProvider({ deps, state, children }: { deps: AppDeps; state: ReadyState; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  const cleanup = useSessionCleanup(client, io, useContext(SessionFeedContext));
  return <SessionCleanupContext value={cleanup}>{children}</SessionCleanupContext>;
}

// 「ステータス」パネルが使う口と、登録を解除した所有PC の値の片付け。パネルはどのページの横にも開くので、最初のページ（R2）のクライアントで送る
export function StatusSourceProvider({ deps, state, online, children }: { deps: AppDeps; state: ReadyState; online: boolean; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const { device } = useScreenIo(deps, state);
  useForgetRemovedStatuses(device, useContext(SessionFeedContext));
  return <StatusSourceContext value={useMemo(() => ({ client, device, online }), [client, device, online])}>{children}</StatusSourceContext>;
}
