import type { ReactNode } from "react";
import { afterEach, expect, it } from "vitest";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { SearchCommand } from "../src/screens/frame/search-command.tsx";
import { SideControls } from "../src/screens/frame/side-controls.tsx";
import { WaitingLink } from "../src/screens/frame/waiting-link.tsx";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import { NO_FEED } from "../src/screens/local/session-feed.ts";
import { PanelToggle } from "../src/screens/local/side-panel.tsx";
import { AppFrame } from "../src/ui/app-frame.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 現状固定: ボタンとリンクの中の線の絵が、どれも同じ枠（大きさ・読み上げに出さない印）で出ることを、今の実装の出力で固定する（#1077）

afterEach(unmountAll);

const none = () => {};
const newSession = { feed: NO_FEED, teamId: null, owned: [] };
const composer = (stop: Parameters<typeof MessageComposer>[0]["stop"]) => (
  <MessageComposer inputs={[]} landed={new Set()} history={() => []} online busy={false} working={stop !== null} stopped={false} now={0} delayReason="local.message.delay.unknown" send={none} withdraw={none} stop={stop} stopState={null} resumable approvalPath={null} />
);
const svg = (shapes: string) => `<svg class="nd-icon" viewBox="0 0 24 24" aria-hidden="true">${shapes}</svg>`;

const CASES: readonly (readonly [name: string, node: ReactNode, icons: readonly string[]])[] = [
  ["枠の一覧へのリンク", <AppFrame key="a" view="main" teams={null} search={null} waiting={null} account={null} side={null} bar={null} sidePane={{ open: true, width: 270, setWidth: none }} sideControls={null}>{null}</AppFrame>, ['<path d="M4 6h16M4 12h16M4 18h16"></path>']],
  ["左ペインの開閉と新しいセッション", <SideControls key="b" open={false} toggle={none} paned {...newSession} />, ['<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path>', '<path d="M12 5v14M5 12h14"></path>']],
  ["アカウント", <AccountMenu key="c" name="acme" teams={[]} attention={0} signout={null} place="header" />, ['<path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 20a8 8 0 0 1 16 0"></path>']],
  ["待っているもの", <WaitingLink key="d" items={[]} place="header" />, ['<path d="M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0"></path>']],
  ["検索", <SearchCommand key="e" {...newSession} onTeamList={none} side={null} />, ['<circle cx="11" cy="11" r="7"></circle><path d="m20 20-4-4"></path>']],
  ["補助パネルの開閉", <PanelToggle key="f" open={false} toggle={none} />, ['<rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z"></path>']],
  ["送る", composer(null), ['<path d="M12 19V5M6 11l6-6 6 6"></path>']],
  ["応答を止める", composer(none), ['<rect x="7" y="7" width="10" height="10" rx="1" fill="currentColor"></rect>']],
];

it.each(CASES)("%s", (_name, node, icons) => {
  const { host } = render(node, {}, "/approvals");
  expect([...host.querySelectorAll("svg.nd-icon")].map((e) => e.outerHTML)).toEqual(icons.map(svg));
});
