# 写しにある主リポジトリとサブリポジトリのうち、取得してあり、計画に無いものを ndf supervisor の計画へ加える（session-claude.md の「プロジェクトの設定の写し」）。
# 計画が回っているときだけ加え、計画が無ければ始めない。回すプロセスが起動の途中なら、2 本目を起動しないよう、立ち上がるまで待つ。
# 計画に入ったことのある印（planned-<clone の名前>。nd ランタイムも session-queues.ts の IN_SUB_REPO で置く）のあるサブリポジトリが計画に無ければ、
# 人が外したもの（ndf supervisor --leave）なので加え直さない（#2191）。先に打った hold_subs が held に入れたものは加えない。
# 値を待っていたもの（awaiting_mark）は、値が入ったら、計画に入ったことがあっても加える。外している途中のこともあるので、計画にあっても打つ
join_plan() {
  local supervisor status repo dir subs scope seen marking awaiting
  [ -n "$(project_repos)" ] || return 0
  supervisor=$(supervisor_name)
  for _ in $(seq 30); do
    status=$(ndf "$supervisor" --status 2> /dev/null) || return 0
    jq -e '.metrics | .state == "running" and (.repos | length) > 0' <<< "$status" > /dev/null || {
      # 加える先の計画がもう無ければ、前に加えられなかった理由も終わっている。中断なら残す
      ! jq -e '.metrics.repos | length == 0' <<< "$status" > /dev/null || while IFS= read -r repo; do clear_sub "$repo" issue_authors_open join_failed; done < <(project_repos sub)
      return 0
    }
    jq -e '.metrics.runner != null' <<< "$status" > /dev/null && break
    sleep 1
  done
  jq -e '.metrics.runner != null' <<< "$status" > /dev/null || return 0
  # 計画を起こす前には、周が終わっていて外せなかったもの
  [ -z "$unleft" ] || leave_held
  [ -z "$unleft" ] || echo "巡回をまだ選んでいないサブリポジトリを、計画から外せませんでした" >&2
  subs=$(project_repos sub) marking=
  [ -z "$subs" ] || takes_sub_patrols || marking=1
  while IFS= read -r repo; do
    dir=$(clone_dir "$repo")
    [ -d "$dir/.git" ] || continue
    ! grep -Fqx -- "$repo" <<< "$held" || continue
    scope=() seen=$work/.nd/planned-${dir##*/} awaiting=$(awaiting_mark "$repo")
    if grep -Fqx -- "$repo" <<< "$subs"; then
      scope=(--scope "$sub_scope")
      # 計画に既にあるもの（前の版で加えたか、AI が加えたもの）にも伝える
      [ -z "$marking" ] || mark_sub "$dir"
    fi
    # 計画のリポジトリは {repo, priority, scope, ...} の形で、repo が場所
    [ ! -e "$awaiting" ] && jq -e --arg d "$dir" '.metrics.repos | map(.repo) | index($d) != null' <<< "$status" > /dev/null && { touch "$seen"; clear_sub "$repo"; continue; }
    if [ "${#scope[@]}" -gt 0 ] && [ -e "$seen" ] && [ ! -e "$awaiting" ]; then
      echo "$repo は人が計画から外したので、加え直しません。戻すには $dir で ndf $supervisor --detach を打ちます" >&2
      # 人が選んだことなので、直す問題としては出さない
      clear_sub "$repo"
      continue
    fi
    if open_to_all "$repo"; then
      echo "$repo は .ndf/release.json の queue.authors が all の公開リポジトリなので、計画へ加えません" >&2
      [ "${#scope[@]}" = 0 ] || note_sub "$repo" issue_authors_open
      continue
    fi
    if (cd "$dir" && with_secrets ndf "$supervisor" --detach "${scope[@]}") >> "$work/.nd/join.log" 2>&1 < /dev/null; then
      touch "$seen"
      rm -f "$awaiting"
      clear_sub "$repo"
    else
      echo "$repo を計画へ加えられませんでした" >&2
      [ "${#scope[@]}" = 0 ] || note_sub "$repo" join_failed
    fi
  done < <(project_repos)
}
