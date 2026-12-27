# root で打つ。シークレットの読み込みと、利用者のコマンドの場所のスクリプトを置き、対話のシェルがプロンプトのたびに読むよう /etc/bash.bashrc の頭に 1 行足す。
# スクリプトは置き場の版が前に読んだ版（ND_SECRETS_REVISION）と違うときだけ env.sh を読み、前の版にだけあった名前（ND_SECRET_NAMES）を消す。
# 値は持たない。利用者の `set -eux` の下で読まれても止まらず、値を書き出さない
secrets-entry)
  bashrc=${ND_BASHRC:-/etc/bash.bashrc}
  cat > "$secrets_loader.new" << 'EOF'
# nd-factory が渡したシークレットを読む（docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」）。値は持たない
case $- in *x*) __nd_x=1 && set +x ;; *) __nd_x= ;; esac
__nd_root=${ND_SECRETS:-/run/nd-secrets} __nd_rev=
[ ! -r "$__nd_root/revision" ] || read -r __nd_rev < "$__nd_root/revision" || __nd_rev=
if [ -n "$__nd_rev" ] && [ "$__nd_rev" != "${ND_SECRETS_REVISION-}" ] && [ -r "$__nd_root/env.sh" ]; then
  for __nd_name in ${ND_SECRET_NAMES-}; do unset "$__nd_name" 2> /dev/null || true; done
  . "$__nd_root/env.sh" || true
fi
[ -z "$__nd_x" ] || set -x
unset __nd_root __nd_rev __nd_name __nd_x
EOF
  chmod 644 "$secrets_loader.new" && mv -f "$secrets_loader.new" "$secrets_loader"
  cat > "$user_path.new" << 'EOF'
# 利用者が会話の中でコマンドを入れた場所を PATH に足す（docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」）。sh と bash のどちらからも読む。
# 会話の Bash は ~/.bashrc の決めた PATH を使うので、その場所と、決まった 2 つの場所を足す。もとの場所より後ろに置き、ndf・claude・git を別のものに替えない
__nd_rest=
[ ! -r "${HOME-}/.bashrc" ] || __nd_rest=$(timeout -k 1 5 bash -c '. "$HOME/.bashrc" > /dev/null 2>&1 < /dev/null; printf %s "$PATH"' 2> /dev/null < /dev/null) || __nd_rest=
__nd_rest=$__nd_rest:${HOME-}/.local/bin:${HOME-}/bin
while [ -n "$__nd_rest" ]; do
  __nd_dir=${__nd_rest%%:*}
  case $__nd_rest in *:*) __nd_rest=${__nd_rest#*:} ;; *) __nd_rest= ;; esac
  case $__nd_dir in /*) case ":$PATH:" in *":$__nd_dir:"*) ;; *) PATH=$PATH:$__nd_dir ;; esac ;; esac
done
export PATH
unset __nd_rest __nd_dir
EOF
  chmod 644 "$user_path.new" && mv -f "$user_path.new" "$user_path"
  # 頭に置く。Debian の bashrc は非対話なら途中で戻る。標準入力がソケットの bash -c（遠隔のシェルとみなす）は BASH_ENV の代わりに bashrc を読むので、そこでも読む
  line="if [ -n \"\${PS1-}\" ]; then PROMPT_COMMAND=\". $secrets_loader\${PROMPT_COMMAND:+;\$PROMPT_COMMAND}\"; elif [ \"\${BASH_ENV-}\" = $secrets_loader ]; then . $secrets_loader; fi # nd-secrets"
  touch "$bashrc"
  if ! grep -qF '# nd-secrets' "$bashrc"; then
    { printf '%s\n' "$line" && cat "$bashrc"; } > "$bashrc.new" && chmod 644 "$bashrc.new" && mv -f "$bashrc.new" "$bashrc"
  fi
  ;;
