import { useEffect, useState } from "react";
import { APP_WINDOW_MEDIA } from "../../app/app-window.ts";
import { useExtensionReady } from "../../app/browser-extension.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useMedia } from "../documents/media.ts";
import { usePollHidden, usePollWhile } from "../shared/poll.ts";
import { reportBrowser } from "./browser-link.ts";

// 登録した Chrome でフロントを開いている間、選べることを API へ知らせ続ける（docs/nd-factory/detail/browser-choice.md）。
// 枠のあるページでは App.tsx が、枠の外の接続専用のページでは browser-page.tsx が置く。何も描かない

/** 知らせる間隔（ミリ秒）。選んでから、選ばれた Chrome がつなぎ始めるまでの長さになる */
const REPORT_MS = 15_000;
/** 同じ Chrome のページのうち、知らせる 1 つが持つロック */
const PRESENCE_LOCK = "nd-browser-presence";

export function BrowserPresence({ client, io }: { client: RouteClient<"R29">; io: ScreenIo }) {
  // アプリの窓は接続を持てない
  const inApp = useMedia(APP_WINDOW_MEDIA);
  const canHold = useExtensionReady() && !inApp;
  const [isTurn, setTurn] = useState(false);
  useEffect(() => {
    if (!canHold) return;
    const leaving = new AbortController();
    let leave = () => {};
    const left = new Promise<void>((resolve) => (leave = resolve));
    void navigator.locks
      .request(PRESENCE_LOCK, { signal: leaving.signal }, () => {
        setTurn(true);
        return left;
      })
      .catch(() => undefined);
    return () => {
      setTurn(false);
      leave();
      leaving.abort();
    };
  }, [canHold]);
  const report = () => {
    if (isTurn) void reportBrowser(client);
  };
  useEffect(() => {
    if (isTurn && io.online()) void reportBrowser(client);
  }, [isTurn, client, io]);
  usePollWhile(report, isTurn, REPORT_MS, io);
  usePollHidden(report, isTurn, REPORT_MS, io);
  return null;
}
