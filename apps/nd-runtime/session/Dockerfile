# 土台のイメージに、Codex・Claude Code の CLI と NDF の、組み立てた時点の最新の版を重ねる層。セッションの間で共有する。
# Kiro は再配布を許さないので入れず、入口（kiro.sh）だけを置く。初めて使うときに配布元から入れる（session-images.md の「Kiro は初めて使うときに入れる」）
# /work の中身は、セッションのボリュームを最初にマウントしたときに Docker が写す
ARG BASE
FROM ${BASE}
# 全画面の表示を使わない。使うかを聞く選択画面が会話の入力を塞ぐため（#764）。
# Claude Code は、セッションの中で更新しない（DISABLE_UPDATES）。動いている会話の途中では替えず、nd ランタイムが始めるときと再開するときに最新にする
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV HOME=/work/.nd/home LANG=C.UTF-8 DOCKER_HOST=unix:///work/.nd/run/docker.sock DISABLE_UPDATES=1 CLAUDE_CODE_NO_FLICKER=0 CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
# Claude Code・Codex は、セッションを始めるときと同じ手順（clis.sh）で、組み立てた時点の最新の版を入れる。Claude Code は公式のネイティブの配布物で、
# 本体を /usr/local/lib/claude に置き、PATH の /usr/local/bin/claude からリンクする（session.sh の claude-entry は、このリンクの先を本物として残し、リンクを入口に置き換える）。
# HOME はセッションのボリュームが覆うので消す。NDF は、公開のリポジトリの既定のブランチの最新を入れる。
# gwscli は、公式の npm のパッケージの最新を入れる。本体は含まず、初めて使うときに配布元から取る（session-images.md の「gwscli は公式の npm のパッケージで入れる」）。
# PATH の gwscli は入口（gwscli.sh）にし、本物は /usr/local/lib/gwscli からリンクする（google-connection.md の「gwscli のコマンド」）。nd-connect は、コネクタの認証を待つコマンド（connector-auth-requests.md の「ワーカーの待ち」）
COPY clis.sh kiro.sh gwscli.sh nd-connect.sh /opt/nd-session/
RUN install -m 755 /opt/nd-session/kiro.sh /usr/local/bin/kiro-cli && bash /opt/nd-session/clis.sh && claude --version && codex --version && npm install -g @googleworkspace/gwscli \
  && ln -s "$(readlink -e /usr/local/bin/gwscli)" /usr/local/lib/gwscli && rm /usr/local/bin/gwscli && install -m 755 /opt/nd-session/gwscli.sh /usr/local/bin/gwscli && install -m 755 /opt/nd-session/nd-connect.sh /usr/local/bin/nd-connect && rm -rf "$HOME" \
  && git init -q /opt/ai-plugins && cd /opt/ai-plugins \
  && git fetch -q --depth 1 https://github.com/devbasex/ai-plugins.git HEAD && git checkout -q FETCH_HEAD \
  && ln -s /opt/ai-plugins/plugins/ndf/bin/ndf /usr/local/bin/ndf \
  && install -d -o node -g node /nd-exchange /work /work/.nd /work/.nd/run "$HOME" "$HOME"/{.claude,.claude/ndf,.claude/ndf/accounts,.claude/ndf/shared,.codex,.config,.config/gh,.local,.local/share,.local/share/kiro-cli}
USER node
RUN claude plugin marketplace add /opt/ai-plugins && claude plugin install ndf@ai-plugins && ndf --version \
  && ln -s .claude/ndf/shared/claude.json "$HOME/.claude.json.link" && rm -rf "$HOME/.claude.json" "$HOME/.claude/backups" && mv "$HOME/.claude.json.link" "$HOME/.claude.json" \
  && git config --global credential.https://github.com.helper '!gh auth git-credential'
COPY tmux.conf /etc/tmux.conf
# Google のファイルには gwscli を使う案内の Skill。Claude Code の管理の置き場に置き、どのセッションの Claude Code にも読ませる
COPY google-files.md /etc/claude-code/.claude/skills/google-files/SKILL.md
# nd ランタイムの配布物は入れない。コンテナを起動するたびに、nd ランタイムが今の版を /opt/nd-session/nd-runtime.mjs へ置く
COPY session.sh nd-relay-container-setup.sh /opt/nd-session/
WORKDIR /work
ENTRYPOINT []
CMD ["sleep", "infinity"]
