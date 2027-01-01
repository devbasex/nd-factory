# `claude` の入口（$2）から呼ばれる。引数にセッションの案内があれば今の版に差し替えて、本物の claude に置き換わる。
# 許可のモードは、会話と、ndf run の Bash を使う担当だけ、確かめを外したものにする（#1126）。受け入れの設定が無い会話は、
# 確認の画面で止まるので auto にする。人と話す会話には、対話の言語を Claude Code の language 設定として渡す（--settings は利用者の settings.json より強い）。
# NDF の裏の実行などが渡す別のシステムプロンプトと、ほかの引数は変えない
claude)
  entry=$2
  shift 2
  args=("$@") head=$guide_head theme='' folder='' talk='' with_butler='' mode_at='' tools=''
  for ((i = 0; i + 1 < $#; i++)); do
    case "${args[i]}" in
    --permission-mode) mode_at=$((i + 1)) ;;
    --tools) tools=${args[i + 1]} ;;
    --append-system-prompt) [[ "${args[i + 1]}" != "$head"* ]] || talk=yes ;;
    esac
  done
  if [ -n "$mode_at" ]; then
    if [ -n "$talk" ]; then
      args[mode_at]=auto
      if jq -e '.skipDangerousModePermissionPrompt == true' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" > /dev/null 2>&1; then args[mode_at]=bypassPermissions; fi
    elif [ "${args[mode_at]}" = acceptEdits ] && [[ ",$tools," = *,Bash,* ]]; then
      args[mode_at]=bypassPermissions
    fi
  fi
  for ((i = 0; i + 1 < $#; i++)); do
    [ "${args[i]}" = --append-system-prompt ] && [[ "${args[i + 1]}" = "$head"* ]] || continue
    if [ -e "$consultation" ]; then
      read -r theme _ folder < "$consultation" || true
      if [ -z "$theme" ] && [ -s "$mission" ]; then read -r _ theme folder < "$mission" || true; fi
    elif [[ "${args[i + 1]}" = *の相談である。* ]]; then
      # テーマを控える前の版で始めた相談は、相談の決まりを落とさないよう、渡された案内のまま始める
      break
    fi
    if [[ "${args[i + 1]}" = *"$butler_head"* ]]; then
      with_butler=yes
      args[i + 1]=$(session_guide '' '' "$butler")$'\n'$butler_guide
    else
      args[i + 1]=$(session_guide "$theme" "$folder")
    fi
  done
  if [ -n "$talk" ] && settings=$(jq -ce '{language: .claude}' "$language" 2> /dev/null); then args=(--settings "$settings" "${args[@]}"); fi
  # ミッションのセッションの会話にだけ、設定の手順書を渡す。起動の引数（start）に書くと、中継が古い引数を使い回すので、ここで付ける
  if [ -n "$talk" ] && [ -s "$mission" ] && [ -d "$scenarios" ]; then args=(--plugin-dir "$scenarios" "${args[@]}"); fi
  # 開発のセッションの、人が会話する Claude Code にだけ、設定の口の Skill を渡す。バトラーと、会話の案内を持たない ndf run のワーカーには渡さない
  if [ -n "$talk" ] && [ -z "$with_butler" ] && [ ! -s "$mission" ] && [ -d "$session_skills" ]; then args=(--plugin-dir "$session_skills" "${args[@]}"); fi
  # 本人が入れたプラグインは、人が会話する Claude Code にだけ渡す。バトラーと、会話の案内を持たない ndf run のワーカーには渡さない（plugins.md の「承認で決めること」の 3）
  if [ -n "$talk" ] && [ -z "$with_butler" ] && [ -d "$plugins" ]; then args=(--plugin-dir "$plugins" "${args[@]}"); fi
  # 人と話す会話にだけ、コネクタの中継を登録する（connectors.md の「コネクタの中継」）。アカウントの置き場にも .claude.json にも書かない。
  # 値を続けて取る引数なので、後ろの引数を巻き込まないよう = でつなぐ
  if [ -n "$talk" ] && [ -r "$secrets/connector/mcp.json" ]; then args=("--mcp-config=$secrets/connector/mcp.json" "${args[@]}"); fi
  # Bash の道具が起こす bash に、後から渡したシークレットも読ませる。利用者の処理が自分の BASH_ENV を渡したら、それを使う
  if [ -z "${BASH_ENV-}" ] && [ -r "$secrets_loader" ]; then export BASH_ENV=$secrets_loader; fi
  # 応答の受信が 2 分途絶えたら、切れたとみなして送り直すか、誤りで応答を終えさせる（既定は 5 分）。一時停止の間に切れた通信に早く気づき、
  # 待っている文を渡すため（session-pause.md の「切れた応答の後」）
  if [ -n "$talk" ]; then export CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=${CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS:-120000}; fi
  exec -a "$entry" "$claude_real" "${args[@]}"
  ;;
