# 入力欄の型と上限

操作の定義の入力欄の形（`fields`）から `npm run generate` が作る生成物である。手で直さない。

## `users.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `display_name` | 文字列 | 必須 | 32 字まで |
| — | `locale` | 列挙（`"ja"`・`"en"`） | 必須 | — |
| — | `conversation_language` | 列挙（`"ja"`・`"en"`・`"zh-Hans"`・`"zh-Hant"`・`"ko"`・`"es"`・`"fr"`・`"de"`） | 任意 | — |
| — | `time_zone` | 文字列（形の決まり） | 必須 | — |
| — | `color_theme` | 列挙（`"standard"`・`"light-modern"`・`"quiet-light"`・`"solarized-light"`・`"dark-modern"`・`"monokai"`・`"solarized-dark"`） | 任意 | — |

## `allowed_domains.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `domain` | 文字列（形の決まり） | 必須 | 1 字以上 |

## `teams.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `name` | 文字列 | 必須 | 1〜100 字 |

## `teams.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `name` | 文字列 | 必須 | 1〜100 字 |

## `seats.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `role` | 列挙（`"owner"`・`"member"`） | 必須 | — |

## `seats.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `invitations.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `email` | 文字列（形の決まり） | 必須 | 1〜254 字 |
| — | `role` | 列挙（`"owner"`・`"member"`） | 必須 | — |

## `invitations.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `projects.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `name` | 文字列 | 必須 | 1〜100 字 |
| — | `primary_repository` | 文字列（形の決まり） | 必須 | — |
| — | `sub_repositories` | 配列（文字列（形の決まり）） | 任意 | 10 件まで |

## `projects.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `name` | 文字列 | 必須 | 1〜100 字 |

## `shared_document_places.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `github_repo` | 文字列（形の決まり） か null | 必須 | — |

## `cloud_federations.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `cloud` = `"aws"` | `cloud` | 定数 `"aws"` | 必須 | — |
| `cloud` = `"aws"` | `role_arn` | 文字列（形の決まり） か null | 必須 | 600 字まで |
| `cloud` = `"aws"` | `delivery` | 列挙（`"always"`・`"ask"`） | 必須 | — |
| `cloud` = `"gcp"` | `cloud` | 定数 `"gcp"` | 必須 | — |
| `cloud` = `"gcp"` | `provider` | 文字列（形の決まり） か null | 必須 | 300 字まで |
| `cloud` = `"gcp"` | `service_account` | 文字列（形の決まり） か null | 必須 | 254 字まで |
| `cloud` = `"gcp"` | `delivery` | 列挙（`"always"`・`"ask"`） | 必須 | — |

## `repositories.add`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `github_repo` | 文字列（形の決まり） | 必須 | — |

## `repositories.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `doc_branch` | 文字列（形の決まり） か null | 必須 | 255 字まで |
| — | `doc_paths` | 配列（文字列（形の決まり）） | 必須 | 1〜10 件 |

## `repositories.remove`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `project_transfers.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `to_team_id` | 文字列（形の決まり） | 必須 | — |

## `project_transfers.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `projects.archive`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `issue_candidates.list`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `query` | 文字列 | 任意 | 1〜100 字 |
| — | `repository` | 文字列（形の決まり） | 任意 | — |
| — | `milestone` | 文字列 | 任意 | 1〜300 字 |
| — | `issue` | 文字列（形の決まり） | 任意 | — |
| — | `assignee` | 文字列（形の決まり） | 任意 | — |

## `approvals.answer`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `answer` = `"approved"` | `answer` | 定数 `"approved"` | 必須 | — |
| `answer` = `"request_changes"` | `answer` | 定数 `"request_changes"` | 必須 | — |
| `answer` = `"request_changes"` | `reason` | 文字列 | 必須 | 1〜2000 字 |
| `answer` = `"rejected"` | `answer` | 定数 `"rejected"` | 必須 | — |
| `answer` = `"rejected"` | `reason` | 文字列 | 任意 | 1〜2000 字 |
| `answer` = `"reply"` | `answer` | 定数 `"reply"` | 必須 | — |
| `answer` = `"reply"` | `option` | 文字列 | 任意 | 1〜200 字 |
| `answer` = `"reply"` | `reason` | 文字列 | 任意 | 1〜2000 字 |
| `answer` = `"as_expected"` | `answer` | 定数 `"as_expected"` | 必須 | — |
| `answer` = `"as_expected"` | `reason` | 文字列 | 任意 | 1〜2000 字 |
| `answer` = `"different"` | `answer` | 定数 `"different"` | 必須 | — |
| `answer` = `"different"` | `step` | 整数 | 必須 | 1〜50 |
| `answer` = `"different"` | `reason` | 文字列 | 必須 | 1〜2000 字 |
| `answer` = `"cannot"` | `answer` | 定数 `"cannot"` | 必須 | — |
| `answer` = `"cannot"` | `reason` | 文字列 | 必須 | 1〜2000 字 |

## `notices.mark_read`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `via` | 列挙（`"web_push"`・`"slack"`） | 任意 | — |

## `notification_targets.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `kind` = `"web_push"` | `kind` | 定数 `"web_push"` | 必須 | — |
| `kind` = `"web_push"` | `endpoint` | 文字列（形の決まり） | 必須 | — |
| `kind` = `"web_push"` | `p256dh` | 文字列（形の決まり） | 必須 | — |
| `kind` = `"web_push"` | `auth` | 文字列（形の決まり） | 必須 | — |
| `kind` = `"web_push"` | `show_details` | 真偽 | 任意 | — |
| `kind` = `"slack"` | `kind` | 定数 `"slack"` | 必須 | — |
| `kind` = `"slack"` | `webhook_url` | 文字列（形の決まり） | 必須 | — |
| `kind` = `"slack"` | `show_details` | 真偽 | 任意 | — |

## `delegations.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `scope_local_machines` = `true` | `client_name` | 文字列 | 必須 | 1〜64 字 |
| `scope_local_machines` = `true` | `kind` | 列挙（`"read"`・`"run"`・`"manage"`） | 必須 | — |
| `scope_local_machines` = `true` | `expires_at` | 文字列（date-time） | 必須 | — |
| `scope_local_machines` = `true` | `scope_local_machines` | 定数 `true` | 必須 | — |
| `scope_local_machines` = `true` | `project_ids` | 配列（文字列（形の決まり）） | 必須 | 100 件まで |
| `scope_local_machines` = `false` | `client_name` | 文字列 | 必須 | 1〜64 字 |
| `scope_local_machines` = `false` | `kind` | 列挙（`"read"`・`"run"`・`"manage"`） | 必須 | — |
| `scope_local_machines` = `false` | `expires_at` | 文字列（date-time） | 必須 | — |
| `scope_local_machines` = `false` | `scope_local_machines` | 定数 `false` | 必須 | — |
| `scope_local_machines` = `false` | `project_ids` | 配列（文字列（形の決まり）） | 必須 | 1〜100 件 |

## `delegations.revoke`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜2000 字 |

## `machines.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `fingerprint` | 文字列 | 必須 | 1〜128 字 |
| — | `name` | 文字列 | 必須 | 1〜64 字 |

## `machines.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `removal_kind` | 列挙（`"no_longer_used"`・`"compromised"`） | 必須 | — |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `machine_detaches.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `removal_kind` | 列挙（`"no_longer_used"`・`"compromised"`） | 必須 | — |
| — | `reason` | 文字列 | 任意 | 1〜10000 字 |

## `machine_teams.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `use` | 列挙（`"on"`・`"off_keep"`・`"off_stop"`） | 必須 | — |

## `machine_concurrency.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `container` | 整数 | 必須 | 1〜64 |
| — | `machine` | 整数 か null | 必須 | 1〜64 |

## `machine_runtime.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `machine_auto_update.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `enabled` | 真偽 | 必須 | — |

## `machine_session_carry.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `enabled` | 真偽 | 必須 | — |

## `machine_registrations.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `machine_registrations.confirm_code`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `local_inputs.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `question_id` | 文字列（形の決まり） か null | 必須 | — |
| — | `answers` | 配列（文字列） | 必須 | 4 件まで |
| — | `images` | 配列（文字列（形の決まり）） | 任意 | 5 件まで |
| — | `origin` | 列挙（`"ask_conversation"`） | 任意 | — |
| — | `feature` | 列挙（`"element_pick"`・`"onboarding"`・`"mission_scenarios"`） | 任意 | — |

## `local_input_images.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `images` | 配列（オブジェクト） | 必須 | 1〜5 件 |

## `local_inputs.withdraw`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `local_inputs.interrupt`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `session_containers.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `machine_id` | 文字列（形の決まり） | 必須 | — |
| — | `repository` | 文字列（形の決まり） | 必須 | — |
| — | `branch` | 文字列（形の決まり） | 任意 | 200 字まで |
| — | `name` | 文字列 | 任意 | 1〜64 字 |
| — | `secret_ids` | 配列（文字列（形の決まり）） | 任意 | 64 件まで |
| — | `clouds` | 配列（列挙（`"aws"`・`"gcp"`）） | 任意 | 2 件まで |
| — | `continue_from` | オブジェクト | 任意 | — |
| — | `first_message` | 文字列 | 任意 | 1〜4000 字 |

## `session_containers.stop`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `force` | 定数 `true` | 任意 | — |

## `session_containers.resume`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `secret_ids` | 配列（文字列（形の決まり）） | 任意 | 64 件まで |
| — | `clouds` | 配列（列挙（`"aws"`・`"gcp"`）） | 任意 | 2 件まで |
| — | `to_machine_id` | 文字列（形の決まり） | 任意 | — |

## `session_containers.restart`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `force` | 定数 `true` | 任意 | — |

## `session_containers.rename`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `name` | 文字列 | 必須 | 1〜64 字 |

## `session_containers.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `confirmed` | オブジェクト | 任意 | — |
| — | `force` | 定数 `true` | 任意 | — |

## `ndf_auths.delete`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `kind` | 列挙（`"github"`・`"claude"`・`"codex"`・`"kiro"`） | 必須 | — |
| — | `name` | 文字列（形の決まり） | 任意 | — |

## `ndf_auths.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `kind` | 列挙（`"claude"`・`"codex"`・`"kiro"`） | 必須 | — |
| — | `name` | 文字列（形の決まり） | 任意 | — |
| — | `unused` | 真偽 | 必須 | — |

## `ndf_auth_logins.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `kind` | 列挙（`"github"`・`"claude"`・`"codex"`・`"kiro"`） | 必須 | — |
| — | `name` | 文字列（形の決まり） | 任意 | — |

## `ndf_auth_logins.code`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `sealed` | オブジェクト | 必須 | — |

## `ndf_auth_logins.cancel`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `dev_containers.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `show` | 真偽 | 必須 | — |

## `ndf_setting_changes.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `value` | 文字列 か null | 必須 | 1〜1000 字 |

## `ndf_setting_pulls.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `changes` | 配列（オブジェクト） | 必須 | 50 件まで |
| — | `dockerfile` | オブジェクト | 任意 | — |

## `secrets.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `holder` = `"user"` | `holder` | 定数 `"user"` | 必須 | — |
| `holder` = `"user"` | `name` | 文字列（形の決まり） | 必須 | 128 字まで |
| `holder` = `"user"` | `kind` | 列挙（`"env"`・`"file"`） | 必須 | — |
| `holder` = `"user"` | `delivery` | 列挙（`"always"`・`"ask"`） | 必須 | — |
| `holder` = `"user"` | `description` | 文字列 | 任意 | 1〜500 字 |
| `holder` = `"user"` | `tool` | 列挙（`"aws_sso"`・`"gcp_adc"`・`"gcp_project"`・`"openai"`・`"gemini"`・`"context7"`・`"devin"`・`"npm"`・`"npmrc"`・`"pypi"`・`"packagist"`・`"slack"`・`"redash"`・`"redmine"`・`"ssh"`・`"kubernetes"`・`"database"`） | 任意 | — |
| `holder` = `"user"` | `project_ids` | 配列（文字列（形の決まり）） | 必須 | 100 件まで |
| `holder` = `"user"` | `value` | 文字列（形の決まり） か オブジェクト | 必須 | 1〜32768 字 |
| `holder` = `"project"` | `holder` | 定数 `"project"` | 必須 | — |
| `holder` = `"project"` | `project_id` | 文字列（形の決まり） | 必須 | — |
| `holder` = `"project"` | `name` | 文字列（形の決まり） | 必須 | 128 字まで |
| `holder` = `"project"` | `kind` | 列挙（`"env"`・`"file"`） | 必須 | — |
| `holder` = `"project"` | `delivery` | 列挙（`"always"`・`"ask"`） | 必須 | — |
| `holder` = `"project"` | `description` | 文字列 | 任意 | 1〜500 字 |
| `holder` = `"project"` | `tool` | 列挙（`"aws_sso"`・`"gcp_adc"`・`"gcp_project"`・`"openai"`・`"gemini"`・`"context7"`・`"devin"`・`"npm"`・`"npmrc"`・`"pypi"`・`"packagist"`・`"slack"`・`"redash"`・`"redmine"`・`"ssh"`・`"kubernetes"`・`"database"`） | 任意 | — |
| `holder` = `"project"` | `value` | 文字列（形の決まり） か オブジェクト | 任意 | 1〜32768 字 |
| `holder` = `"team"` | `holder` | 定数 `"team"` | 必須 | — |
| `holder` = `"team"` | `team_id` | 文字列（形の決まり） | 必須 | — |
| `holder` = `"team"` | `name` | 文字列（形の決まり） | 必須 | 128 字まで |
| `holder` = `"team"` | `kind` | 列挙（`"env"`・`"file"`） | 必須 | — |
| `holder` = `"team"` | `delivery` | 列挙（`"always"`・`"ask"`） | 必須 | — |
| `holder` = `"team"` | `description` | 文字列 | 任意 | 1〜500 字 |
| `holder` = `"team"` | `tool` | 列挙（`"aws_sso"`・`"gcp_adc"`・`"gcp_project"`・`"openai"`・`"gemini"`・`"context7"`・`"devin"`・`"npm"`・`"npmrc"`・`"pypi"`・`"packagist"`・`"slack"`・`"redash"`・`"redmine"`・`"ssh"`・`"kubernetes"`・`"database"`） | 任意 | — |
| `holder` = `"team"` | `project_ids` | 配列（文字列（形の決まり）） | 必須 | 100 件まで |
| `holder` = `"team"` | `value` | 文字列（形の決まり） か オブジェクト | 必須 | 1〜32768 字 |

## `secrets.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| `holder` = `"user"` | `holder` | 定数 `"user"` | 必須 | — |
| `holder` = `"user"` | `kind` | 列挙（`"env"`・`"file"`） | 任意 | — |
| `holder` = `"user"` | `delivery` | 列挙（`"always"`・`"ask"`） | 任意 | — |
| `holder` = `"user"` | `description` | 文字列 か null | 任意 | 1〜500 字 |
| `holder` = `"user"` | `value` | 文字列（形の決まり） か オブジェクト | 任意 | 1〜32768 字 |
| `holder` = `"user"` | `project_ids` | 配列（文字列（形の決まり）） | 任意 | 100 件まで |
| `holder` = `"project"` | `holder` | 定数 `"project"` | 必須 | — |
| `holder` = `"project"` | `project_id` | 文字列（形の決まり） | 必須 | — |
| `holder` = `"project"` | `kind` | 列挙（`"env"`・`"file"`） | 任意 | — |
| `holder` = `"project"` | `delivery` | 列挙（`"always"`・`"ask"`） | 任意 | — |
| `holder` = `"project"` | `description` | 文字列 か null | 任意 | 1〜500 字 |
| `holder` = `"project"` | `value` | 文字列（形の決まり） か オブジェクト | 任意 | 1〜32768 字 |
| `holder` = `"team"` | `holder` | 定数 `"team"` | 必須 | — |
| `holder` = `"team"` | `team_id` | 文字列（形の決まり） | 必須 | — |
| `holder` = `"team"` | `kind` | 列挙（`"env"`・`"file"`） | 任意 | — |
| `holder` = `"team"` | `delivery` | 列挙（`"always"`・`"ask"`） | 任意 | — |
| `holder` = `"team"` | `description` | 文字列 か null | 任意 | 1〜500 字 |
| `holder` = `"team"` | `value` | 文字列（形の決まり） か オブジェクト | 任意 | 1〜32768 字 |
| `holder` = `"team"` | `project_ids` | 配列（文字列（形の決まり）） | 任意 | 100 件まで |

## `session_secrets.give`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `secret_ids` | 配列（文字列（形の決まり）） | 必須 | 1〜64 件 |

## `secret_scans.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |

## `secret_transfers.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `scan_id` | 文字列（形の決まり） | 必須 | — |
| — | `entries` | 配列（オブジェクト） | 必須 | 1〜64 件 |

## `secret_checks.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `project_id` | 文字列（形の決まり） | 必須 | — |
| — | `secret_id` | 文字列（形の決まり） | 必須 | — |
| — | `notify` | オブジェクト | 任意 | — |

## `spend_caps.update`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `amount` | 整数 | 必須 | 0〜10000000000 |

## `audit_records.list`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `project_id` | 文字列（形の決まり） | 任意 | — |
| — | `actor` | 文字列（形の決まり） | 任意 | — |
| — | `entry` | 列挙（`"screen"`・`"api"`・`"mcp"`・`"runner"`・`"machine"`・`"github"`・`"scheduled"`・`"db_setup"`） | 任意 | — |
| — | `from` | 文字列（date-time） | 任意 | — |
| — | `to` | 文字列（date-time） | 任意 | — |

## `organizers.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `project_id` | 文字列（形の決まり） | 必須 | — |
| — | `title` | 文字列 | 必須 | 1〜200 字 |

## `organizers.close`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜2000 字 |

## `organizer_messages.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `kind` | 列挙（`"instruction"`・`"question"`・`"issue_request"`） | 必須 | — |
| — | `body` | 文字列 | 必須 | 1〜8000 字 |

## `organizer_messages.withdraw`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜2000 字 |
