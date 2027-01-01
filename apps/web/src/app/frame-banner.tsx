import { type ComponentProps, createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { operationKey, reasonKey } from "../i18n/translate.ts";
import type { ApiSender } from "../offline/api-transport.ts";
import { WITHDRAW } from "../offline/conversation.ts";
import type { SessionFeed } from "../screens/local/session-feed.ts";
import { SessionKeptNotice } from "../screens/local/session-cleanup.tsx";
import { HeldListDialog, type HeldPlaces } from "../screens/held-list.tsx";
import { recheckHeld } from "../screens/shared/held-recheck.ts";
import { Button } from "../ui/button.tsx";
import { OfflineBanner } from "../ui/offline-banner.tsx";
import { StorageBanner } from "../screens/local/storage-banner.tsx";
import { MfaBanner } from "../screens/mfa-banner.tsx";
import { UpdateNotice } from "../ui/update-notice.tsx";
import type { AppUpdate } from "../sw/update.ts";
import type { AllowedDomainsState } from "./allowed-domains.ts";
import { DeviceProblemBanner } from "./device-problem.tsx";
import { EMPTY_DEVICE } from "./device-state.ts";
import type { RouteClient, ScreenIo } from "./operations.ts";
import { DeviceContext, DeviceProblemContext } from "./device-context.ts";
import { SignoutContext } from "./signout-screens.tsx";

// この版では API が動かないときの、新しい版への切り替え。知らせを出さない間は null
export const StaleContext = createContext<AppUpdate | null>(null);

// 確認のダイアログからの、許可されたドメインの登録の失敗。リンクは開いた後なので、帯で知らせる
export const AllowFailedContext = createContext<Pick<AllowedDomainsState, "failed" | "dismiss">>({ failed: null, dismiss: () => {} });

function AllowFailedBanner() {
  const { t } = useI18n();
  const { failed, dismiss } = useContext(AllowFailedContext);
  if (failed === null) return null;
  return (
    <div className="nd-banner" role="status" data-part="allow-failed">
      <span>{t("externalLink.notAllowed", { domain: failed.domain, reason: t(failed.reason) })}</span>
      <Button onClick={dismiss}>{t("common.close")}</Button>
    </div>
  );
}

const noSubscribe = () => () => {};

const noSnapshot = () => EMPTY_DEVICE;

// 帯の件数と保留の一覧。端末のデータを開いていなければ、確定待ちと保留の件は無い。
// 結果の分からない直の送信の記録は、ページを開いたとき・つながったとき・一覧を開いたときに確かめ直す（held-recheck.ts）
function Banner({ online, io, send, places }: { online: boolean; io: ScreenIo; send: ApiSender; places: HeldPlaces }) {
  const view = useContext(DeviceContext);
  const problem = useContext(DeviceProblemContext);
  const signout = useContext(SignoutContext);
  const state = useSyncExternalStore(view?.subscribe ?? noSubscribe, view?.snapshot ?? noSnapshot);
  const [open, setOpen] = useState(false);
  const changed = useCallback(() => void view?.refresh(), [view]);
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  // このタブで確かめ直している間は、重ねて始めない
  const checking = useRef<Promise<void> | null>(null);
  const recheck = useCallback((): Promise<void> => {
    if (view === undefined || io.device === null) return Promise.resolve();
    checking.current ??= recheckHeld({ io, send, list: view.heldItems, locks: navigator.locks, blind: window.localStorage, returnTo: `${pathname}${search}` })
      .catch(() => {})
      .finally(() => {
        checking.current = null;
      });
    return checking.current;
  }, [view, io, send, pathname, search]);
  useEffect(() => {
    if (online) void recheck();
  }, [online, recheck]);
  // 取り下げは拒まれると送る列から消え、保留の件にも残らないので、ページを離れていても分かるように帯に理由を出す
  const notices = (view === undefined ? [] : state.results)
    .filter((r) => r.kind === "rejected" && r.operation === WITHDRAW)
    .map((r) => ({
      key: r.key,
      text: t("offline.rejected", { operation: t(operationKey(r.operation)), reason: t(reasonKey(r.reason ?? "")) }),
    }));
  return (
    <>
      <OfflineBanner
        online={online}
        pending={view === undefined ? 0 : state.pending.length}
        held={view === undefined ? 0 : state.held}
        onShowHeld={view === undefined ? undefined : () => setOpen(true)}
        notices={notices}
        onDismiss={view?.dismiss}
      />
      <DeviceProblemBanner problem={problem} resignIn={signout} />
      <AllowFailedBanner />
      {view === undefined ? null : (
        <HeldListDialog
          store={view.heldStore}
          quarantined={state.quarantined}
          open={open}
          read={view.readHeld}
          recheck={recheck}
          places={places}
          authzMark={state.authzMark}
          onClose={() => setOpen(false)}
          onChanged={changed}
          onStale={view.stale}
        />
      )}
    </>
  );
}

/** ページの本文の列の上に出す帯。storage は所有PC の操作、targets は通知先の有無と多要素認証の変更を読む操作のクライアント */
export function FrameBanners({ feed, storage, targets, ...banner }: ComponentProps<typeof Banner> & { feed: SessionFeed; storage: RouteClient<"R19">; targets: RouteClient<"R14"> }) {
  const stale = useContext(StaleContext);
  return (
    <>
      {/* どちらも本文の列の上に留まるので、1 つずつ出す */}
      {stale === null ? <SessionKeptNotice /> : <UpdateNotice update={stale} />}
      <Banner {...banner} />
      <MfaBanner client={targets} online={banner.online} />
      <StorageBanner machines={feed.kind === "ready" ? feed.machines : []} client={storage} targets={targets} io={banner.io} reload={feed.reload} />
    </>
  );
}
