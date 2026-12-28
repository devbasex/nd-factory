import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { helpPath } from "../../routes/route-table.ts";

/** サイドカーを起こせないときの直し方（docs/nd-factory/manual/docker-sidecar.md）へのリンク。id は help-page.json のもの */
export function DockerHelp() {
  const { t } = useI18n();
  return (
    <p>
      <Link to={helpPath("docker-sidecar")} data-part="docker-help">
        {t("local.control.dockerProblem.help")}
      </Link>
    </p>
  );
}

/** サイドカーを起こせず、Docker の無いまま始めたことと理由（session-containers.md の「サイドカーを起こせないとき」）。答えを待つものではないので、承認の行にはしない */
export function DockerProblemNote({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="control-docker-problem">
      <p>{t("local.control.dockerProblem.title")}</p>
      {text === "" ? null : <pre data-part="control-docker-problem-text">{text}</pre>}
      <DockerHelp />
    </div>
  );
}
