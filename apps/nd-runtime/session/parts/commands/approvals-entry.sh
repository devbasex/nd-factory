# root で打つ。`nd-approvals` の入口を置く（docs/nd-factory/detail/session-claude.md の「承認の行を確かめる」）。中身は nd ランタイムの `nd-approvals` で、
# 下の runtime の手順から打つ
approvals-entry)
  approvals=${ND_APPROVALS_ENTRY:-/usr/local/bin/nd-approvals}
  # `nd-secret-transfer`（docs/nd-factory/secret-transfer.md の「相談しながら送る」）と `nd-settings`（docs/nd-factory/detail/setting-plans.md の「設定の案」）と
  # `nd-secret-check`（docs/nd-factory/mission-scenario-checks.md の「接続の確認」）と `nd-storage`（docs/nd-factory/disk-space.md の「判断する AI」）と `nd-session-message`（docs/nd-factory/detail/session-messages.md）と
  # `nd-browser`（docs/nd-factory/local-browser.md）と `nd-feature-usage`（docs/nd-factory/feature-usage.md の「セッションの中で読む」）と
  # `nd-report-issue`（docs/nd-factory/problem-report.md の「公開のリポジトリへの起票」）と `nd-diagnose`（docs/nd-factory/runtime-log-reading.md）も、同じ場所に同じ形で置く
  for name in nd-approvals nd-secret-transfer nd-settings nd-secret-check nd-storage nd-session-message nd-browser nd-feature-usage nd-report-issue nd-diagnose nd-aws-profile nd-ticket-scan; do
    entry=${approvals%/*}/$name how="runtime $name"
    # AWS のプロファイルは、置き場を書く `secrets` と同じ、このスクリプトの手順で足す。Redmine の走査も、下の手順で打つ
    case "$name" in nd-aws-profile | nd-ticket-scan) how=${name#nd-} ;; esac
    printf '#!/bin/sh\nexec bash "%s" %s "$@"\n' "$0" "$how" > "$entry.new"
    chmod 755 "$entry.new" && mv -f "$entry.new" "$entry" || exit 1
  done
  ;;
