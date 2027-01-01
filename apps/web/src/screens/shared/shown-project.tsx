import { createContext, useContext } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";

// 「承認待ち・問い合わせ」の行と詳細に出す、どのプロジェクトの依頼か（docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」）

/** 出すプロジェクト。none は結び付かない依頼、unread は名前を読めないもの（名前も ID も出さない）、loading はまだ読んでいるもの */
export type ShownProject = { readonly name: { readonly kind: "named"; readonly text: string } | { readonly kind: "none" | "unread" | "loading" }; readonly repositories: readonly string[] };

/** プロジェクトの印と名前。印の絵は読み上げないので、語でも「プロジェクト」と伝える */
export function ProjectName({ project: { name } }: { project: ShownProject }) {
  const { t } = useI18n();
  return (
    <span className="nd-project-name" data-part="project">
      {/* 箱の絵。フォルダーの絵は「リポジトリ」の入口が使う */}
      <Icon>
        <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9" />
      </Icon>
      {name.kind === "named" ? (
        <span>
          <span className="nd-visually-hidden">{t("screens.approvals.project.label")} </span>
          {name.text}
        </span>
      ) : (
        <span data-project-state={name.kind}>{t(`screens.approvals.project.${name.kind}`)}</span>
      )}
    </span>
  );
}

/** 詳細の題のすぐ上に出す、プロジェクトの名前とリポジトリ。長い名前も切らずに折り返す */
export function ProjectHead({ project }: { project: ShownProject }) {
  return (
    <p className="nd-project-head" data-part="detail-project">
      <ProjectName project={project} />
      {project.repositories.length === 0 ? null : (
        <span className="nd-note" data-part="repositories">
          {project.repositories.join(" · ")}
        </span>
      )}
    </p>
  );
}

/** 開いている詳細のプロジェクト。会話の中など、ほかの所で描く答えの欄では null */
export const AnswerProjectContext = createContext<ShownProject | null>(null);

/** 回答や対処のボタンのそばに出す、どのプロジェクトの依頼か */
export function AnswerProject() {
  const project = useContext(AnswerProjectContext);
  return project === null ? null : (
    <span className="nd-answer-project" data-part="answer-project">
      <ProjectName project={project} />
    </span>
  );
}
