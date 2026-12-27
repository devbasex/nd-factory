import { Suspense, useEffect, useState } from "react";
import { createBrowserRouter, RouterProvider, useParams } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { ErrorBoundary } from "../screens/shared/error-boundary.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import type { BootState } from "./boot.ts";
import { HelpScreen } from "./help-screen.ts";

// ルートマップのほかのページは、読み込み直して起動からやり直す
function Reloaded() {
  useEffect(() => window.location.reload(), []);
  return <Loading />;
}

function SignedOutHelpPage() {
  const { t } = useI18n();
  const { documentId } = useParams();
  return (
    <main id="main" className="nd-help-page" tabIndex={-1}>
      <ErrorBoundary resetKeys={[documentId]} fallback={() => <ErrorNotice code="unavailable" onRetry={() => window.location.reload()} />}>
        <Suspense fallback={<Loading />}>
          <HelpScreen
            documentId={documentId}
            exit={
              <a className="nd-button" href={routePath("R2")}>
                {t("help.backToSignin")}
              </a>
            }
          />
        </Suspense>
      </ErrorBoundary>
    </main>
  );
}

// サインインしていない人のヘルプ（docs/nd-factory/help.md の「URL」）。枠の無い 1 枚のページで、API を呼ばない
export function SignedOutHelp() {
  const [router] = useState(() =>
    createBrowserRouter([
      { path: routePath("R30"), element: <SignedOutHelpPage /> },
      { path: "*", element: <Reloaded /> },
    ]),
  );
  return <RouterProvider router={router} />;
}

/** 使える状態にならず、ヘルプだけを読める起動の状態 */
export const HELP_ONLY: ReadonlySet<BootState["kind"]> = new Set<BootState["kind"]>(["config_unavailable", "login_waiting", "signin", "restore_unavailable"]);
