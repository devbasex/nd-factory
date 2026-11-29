# 入力欄の型と上限

操作の定義の入力欄の形（`fields`）から `npm run generate` が作る生成物である。手で直さない。

## `organizers.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `project_id` | 文字列（形の決まり） | 必須 | — |
| — | `title` | 文字列 | 必須 | 1〜200 字 |

## `organizer_messages.create`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `kind` | 列挙（`"instruction"`・`"question"`・`"issue_request"`） | 必須 | — |
| — | `body` | 文字列 | 必須 | 1〜8000 字 |

## `organizer_messages.withdraw`

| 枝 | 入力欄 | 型 | 必須 | 上限 |
| --- | --- | --- | --- | --- |
| — | `reason` | 文字列 | 任意 | 1〜2000 字 |
