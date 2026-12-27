# 待機モードに入る（docs/nd-factory/detail/session-restarts.md の「待機モード」）。nd ランタイムが、進行中も順番待ちも無いまま 50 分たったセッションで打つ。
# コンテナとオーガナイザーの会話は止めない。動いているすべての対話の会話に引継ぎ文書を直させ、オーガナイザーは新しい会話へ切り替えて人の入力を待たせ、バトラーと計画を止め、印を置いて「standby_at: <時刻>」の 1 行を出す。
# 動いている実行か順番を待つ実行があれば、何もせずに 3 で終わる（nd ランタイムは測り直す）。入っていれば、入った時刻を出すだけにする。テーマの相談では何もしない
standby)
  handoff_within=120
  if [ -s "$standby_mark" ]; then echo "standby_at: $(cat "$standby_mark")"; exit 0; fi
  [ -e "$consultation" ] || exit 0
  read -r theme _ < "$consultation" || true
  [ -z "$theme" ] || exit 0
  dir=$(organizer_dir) && [ -d "$dir" ] || exit 0
  cd "$dir"
  runs=$(with_secrets ndf run --status) || exit 3
  ! jq -e 'any(.items[]?; .result | IN("running", "queued"))' <<< "$runs" > /dev/null || exit 3
  rm -f "$stop_interrupt"
  handoff=$(handoff_standby "$handoff_within") || handoff='{"handoff_skipped":"failed"}'
  # バトラーは引継ぎ文書を直してから止める。戻すときの新しい会話が引継ぎ文書から始まる
  ndf relay stop "$butler" > /dev/null 2>&1 || true
  # 計画は --stop で止める（中断の間も計画の確かめは GitHub を読むので --pause は使わない）。--stop は中断の求めを消すので、人の中断は印に残す
  supervisor=$(supervisor_name)
  plan=$(ndf "$supervisor" --status 2> /dev/null | jq -r '.metrics | if (.repos | length) == 0 then "none" else .state end' 2> /dev/null || true)
  [ "$plan" = none ] || [ -z "$plan" ] || touch "$standby_plan"
  [ "$plan" != paused ] || touch "$standby_paused"
  ndf "$supervisor" --stop > /dev/null 2>&1 || true
  at=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '%s\n' "$at" > "$standby_mark"
  echo "standby_at: $at"
  echo "left: $(jq -cn --argjson handoff "$handoff" '{unpushed: [], runs: []} + $handoff')"
  ;;
