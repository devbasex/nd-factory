import { useContext } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { HelpCloseContext, HelpScreen } from "../help-screen.ts";
import type { ScreenProps } from "../route-screen.tsx";

export function RouteScreen({ params }: ScreenProps) {
  const { t } = useI18n();
  const close = useContext(HelpCloseContext);
  return <HelpScreen documentId={params["documentId"]} exit={close === null ? null : <Button onClick={close}>{t("help.close")}</Button>} />;
}
