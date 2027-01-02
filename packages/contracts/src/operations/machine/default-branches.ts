import { z } from "zod";
import { idOf } from "../../ids.ts";
import { repositoryFacts } from "../../rows/local/session-containers.ts";
import { githubRepo } from "../../values.ts";

// 既定のブランチの承認の範囲（#4014。users-and-teams.md の「既定のブランチの承認の範囲」）。最初の 1 件の案内を開いた会話がある間だけ頼む

// 読む頼み。repository はセッションのリポジトリ
export const defaultBranchWanted = z.strictObject({ session_id: idOf("ses"), repository: githubRepo });
export type DefaultBranchWanted = z.infer<typeof defaultBranchWanted>;
// 読めた値。読めない値は項目ごと省く
export const defaultBranchFacts = repositoryFacts.omit({ branches: true, branches_remaining: true, github_login: true });
export type DefaultBranchFacts = z.infer<typeof defaultBranchFacts>;
// 読んだ結果。既定のブランチを読めなければ facts は null で、API は前に読めた 3 つの値を消す
export const defaultBranchRead = z.strictObject({ session_id: idOf("ses"), facts: defaultBranchFacts.nullable() });
export type DefaultBranchRead = z.infer<typeof defaultBranchRead>;
