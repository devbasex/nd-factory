import { ActionResult } from "./action-result.tsx";
import { AppFrame } from "./app-frame.tsx";
import { Button } from "./button.tsx";
import { Collapsible } from "./collapsible.tsx";
import { ComboboxOption } from "./combobox-option.tsx";
import { ConfirmDialog } from "./confirm-dialog.tsx";
import { CopyButton } from "./copy-button.tsx";
import { DataList } from "./data-list.tsx";
import { DetailList } from "./detail-list.tsx";
import { DocumentBody } from "./document-body.tsx";
import { EmptyState } from "./empty-state.tsx";
import { ErrorNotice } from "./error-notice.tsx";
import { ExternalLinkDialog } from "./external-link-dialog.tsx";
import { FailureSteps } from "./failure-steps.tsx";
import { FormDialog } from "./form-dialog.tsx";
import { GithubRef } from "./github-ref.tsx";
import { GuideText } from "./guide-text.tsx";
import { Loading } from "./loading.tsx";
import { Menu } from "./menu.tsx";
import { MoneyText } from "./money-text.tsx";
import { OfflineBanner } from "./offline-banner.tsx";
import { PendingBadge } from "./pending-badge.tsx";
import { RoleIcon } from "./role-icon.tsx";
import { SelectField } from "./select-field.tsx";
import { StatusBadge } from "./status-badge.tsx";
import { TextField } from "./text-field.tsx";
import { TimeText } from "./time-text.tsx";
import { ToastStack } from "./toast-stack.tsx";
import { TopBar } from "./top-bar.tsx";
import { UpdateNotice } from "./update-notice.tsx";
import { UrlText } from "./url-text.tsx";
import { WorkingNote } from "./working-note.tsx";

// 部品のカタログ。このディレクトリの *.tsx と両方向で一致することを単体テストが照合する

export const CATALOG = [
  { name: "AppFrame", file: "app-frame.tsx", component: AppFrame },
  { name: "Menu", file: "menu.tsx", component: Menu },
  { name: "TopBar", file: "top-bar.tsx", component: TopBar },
  { name: "DataList", file: "data-list.tsx", component: DataList },
  { name: "DetailList", file: "detail-list.tsx", component: DetailList },
  { name: "Collapsible", file: "collapsible.tsx", component: Collapsible },
  { name: "StatusBadge", file: "status-badge.tsx", component: StatusBadge },
  { name: "RoleIcon", file: "role-icon.tsx", component: RoleIcon },
  { name: "EmptyState", file: "empty-state.tsx", component: EmptyState },
  { name: "Loading", file: "loading.tsx", component: Loading },
  { name: "ErrorNotice", file: "error-notice.tsx", component: ErrorNotice },
  { name: "FailureSteps", file: "failure-steps.tsx", component: FailureSteps },
  { name: "GuideText", file: "guide-text.tsx", component: GuideText },
  { name: "ComboboxOption", file: "combobox-option.tsx", component: ComboboxOption },
  { name: "ConfirmDialog", file: "confirm-dialog.tsx", component: ConfirmDialog },
  { name: "FormDialog", file: "form-dialog.tsx", component: FormDialog },
  { name: "ExternalLinkDialog", file: "external-link-dialog.tsx", component: ExternalLinkDialog },
  { name: "GithubRef", file: "github-ref.tsx", component: GithubRef },
  { name: "OfflineBanner", file: "offline-banner.tsx", component: OfflineBanner },
  { name: "PendingBadge", file: "pending-badge.tsx", component: PendingBadge },
  { name: "ActionResult", file: "action-result.tsx", component: ActionResult },
  { name: "TimeText", file: "time-text.tsx", component: TimeText },
  { name: "MoneyText", file: "money-text.tsx", component: MoneyText },
  { name: "DocumentBody", file: "document-body.tsx", component: DocumentBody },
  { name: "CopyButton", file: "copy-button.tsx", component: CopyButton },
  { name: "Button", file: "button.tsx", component: Button },
  { name: "TextField", file: "text-field.tsx", component: TextField },
  { name: "SelectField", file: "select-field.tsx", component: SelectField },
  { name: "UpdateNotice", file: "update-notice.tsx", component: UpdateNotice },
  { name: "ToastStack", file: "toast-stack.tsx", component: ToastStack },
  { name: "UrlText", file: "url-text.tsx", component: UrlText },
  { name: "WorkingNote", file: "working-note.tsx", component: WorkingNote },
] as const;
