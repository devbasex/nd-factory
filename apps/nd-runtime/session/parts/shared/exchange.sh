exchange=${ND_EXCHANGE:-/nd-exchange}
# 相談の作業場所で git を打つ。作業場所の設定が指すフックとコマンドを動かさない
quiet_git() { git -c safe.directory='*' -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }
