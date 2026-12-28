import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useRouteError } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { rememberRenderFailure } from "../offline/front-failures.ts";
import { type RouteDef, ROUTES } from "../routes/route-table.ts";
import { ErrorBoundary } from "../screens/shared/error-boundary.tsx";
import { usePlace } from "../screens/shared/place.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { ToastStack } from "../ui/toast-stack.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { withoutStored } from "./device-view.ts";
import type { ScreenIo } from "./operations.ts";

// ページを描けなかったら、枠を残して読み直しの操作を出す。1 回目は端末の写しを使わずに描き直し、それでも描けなければ
// ページを読み込み直す
export function GuardedScreen({ route, io, reload, children }: { route: RouteDef; io: ScreenIo; reload: () => void; children: (io: ScreenIo) => ReactNode }) {
  const { t } = useI18n();
  const { pathname } = usePlace();
  const [retried, setRetried] = useState<string | null>(null);
  const again = retried === pathname;
  const used = useMemo(() => (again && io.device !== null ? { ...io, device: withoutStored(io.device) } : io), [again, io]);
  return (
    <ErrorBoundary
      resetKeys={[pathname]}
      fallback={(reset) => (
        <>
          <TopBar title={t(route.titleKey)} />
          <ErrorNotice
            code="unavailable"
            onRetry={() => {
              if (again) return reload();
              setRetried(pathname);
              reset();
            }}
          />
        </>
      )}
    >
      {children(used)}
    </ErrorBoundary>
  );
}

// フロントの外の枠まで描けなかったときの表示
export function FrameFailed({ reload }: { reload: () => void }) {
  const error = useRouteError();
  useEffect(() => rememberRenderFailure(error), [error]);
  return (
    <>
      <ErrorNotice code="unavailable" onRetry={reload} />
      {/* 枠が無い間も、「問題を伝える」で伝えたことを出す。トーストを描けなくても、上の案内は残す */}
      <ErrorBoundary resetKeys={[]} fallback={() => null}>
        <ToastStack />
      </ErrorBoundary>
    </>
  );
}

// 会話のルート（R17）。パネルの配置のチャットのタブは、URL の外でこのルートの部品を描く
export const SESSION_ROUTE = ROUTES.find((route) => route.id === "R17")!;

export const APPROVALS_ROUTE = ROUTES.find((route) => route.id === "R16")!;
