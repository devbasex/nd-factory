# 土台のイメージに、版を決めた Codex・Kiro・Claude Code の CLI と NDF と code-server を重ねる層。セッションの間で共有する。
# /work の中身は、セッションのボリュームを最初にマウントしたときに Docker が写す
ARG BASE
# セッションのエディターの code-server（docs/nd-factory/detail/session-editor.md の「配り方とメモリ」）。配布元のファイルを、CPU ごとに決めた
# SHA-256 と照合して入れ、合わなければ組み立てを止める。別の段で入れて最後に写すので、code-server を上げてもほかの CLI の層を組み直さず、
# ほかの CLI を上げても code-server を取り直さない
FROM ${BASE} AS code-server
ARG CODE_SERVER_VERSION
ARG CODE_SERVER_SHA256_AARCH64
ARG CODE_SERVER_SHA256_X86_64
RUN case "$(uname -m)" in aarch64) arch=arm64 sha256=$CODE_SERVER_SHA256_AARCH64 ;; x86_64) arch=amd64 sha256=$CODE_SERVER_SHA256_X86_64 ;; *) echo "code-server の無い CPU: $(uname -m)" >&2 && exit 1 ;; esac \
  && curl -fsSLo /tmp/code-server.tar.gz "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-${arch}.tar.gz" \
  && echo "$sha256  /tmp/code-server.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/code-server && tar -xzf /tmp/code-server.tar.gz -C /opt/code-server --strip-components 1 && rm -f /tmp/code-server.tar.gz \
  && /opt/code-server/bin/code-server --version
FROM ${BASE}
# 全画面の表示を使わない。使うかを聞く選択画面が会話の入力を塞ぐため（#764）。
# 版は nd ランタイムが決めるので、Claude Code をセッションの中で更新しない（DISABLE_UPDATES）
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV HOME=/work/.nd/home LANG=C.UTF-8 DOCKER_HOST=unix:///work/.nd/run/docker.sock DISABLE_UPDATES=1 CLAUDE_CODE_NO_FLICKER=0 CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
# Kiro は、土台の glibc の版によらず動く musl の配布物を、決めた SHA-256 と照合して入れる
ARG CODEX_VERSION
ARG KIRO_CLI_VERSION
ARG KIRO_CLI_SHA256_AARCH64
ARG KIRO_CLI_SHA256_X86_64
RUN npm install -g "@openai/codex@${CODEX_VERSION}" \
  && case "$(uname -m)" in aarch64) sha256=$KIRO_CLI_SHA256_AARCH64 ;; x86_64) sha256=$KIRO_CLI_SHA256_X86_64 ;; *) echo "Kiro の CLI の無い CPU: $(uname -m)" >&2 && exit 1 ;; esac \
  && curl -fsSLo /tmp/kiro.tar.gz "https://prod.download.cli.kiro.dev/stable/${KIRO_CLI_VERSION}/kirocli-$(uname -m)-linux-musl.tar.gz" \
  && echo "$sha256  /tmp/kiro.tar.gz" | sha256sum -c - \
  && mkdir /tmp/kiro && tar -xzf /tmp/kiro.tar.gz -C /tmp/kiro && install -m 755 /tmp/kiro/kirocli/bin/* /usr/local/bin/ \
  && rm -rf /tmp/kiro /tmp/kiro.tar.gz "$HOME" && codex --version && kiro-cli --version && rm -rf "$HOME"
ARG CLAUDE_CODE_VERSION
ARG NDF_COMMIT
# Claude Code は公式のネイティブの導入で、決めた版を入れる（Node の版に依らない）。導入は一時の HOME で行い、
# 本体を /usr/local/lib/claude へ写し、PATH の /usr/local/bin/claude からリンクする（HOME はセッションのボリュームが覆うので消す。
# session.sh の claude-entry は、このリンクの先を本物として残し、リンクを入口に置き換える）。入った版を確かめ、違えば組み立てを止める。
# DISABLE_UPDATES は導入そのものも止めるので、導入のときだけ外す
RUN tmp=$(mktemp -d) && curl -fsSL https://claude.ai/install.sh | env -u DISABLE_UPDATES HOME="$tmp" bash -s "${CLAUDE_CODE_VERSION}" \
  && install -D -m 755 "$(readlink -f "$tmp/.local/bin/claude")" /usr/local/lib/claude/claude && ln -s ../lib/claude/claude /usr/local/bin/claude \
  && rm -rf "$tmp" "$HOME" \
  && claude --version | grep -F "${CLAUDE_CODE_VERSION}" && rm -rf "$HOME" \
  && git init -q /opt/ai-plugins && cd /opt/ai-plugins \
  && git fetch -q --depth 1 https://github.com/devbasex/ai-plugins.git "${NDF_COMMIT}" && git checkout -q FETCH_HEAD \
  && ln -s /opt/ai-plugins/plugins/ndf/bin/ndf /usr/local/bin/ndf \
  && install -d -o node -g node /nd-exchange /work /work/.nd /work/.nd/run "$HOME" "$HOME"/{.claude,.claude/ndf,.claude/ndf/accounts,.claude/ndf/shared,.codex,.config,.config/gh,.local,.local/share,.local/share/kiro-cli}
USER node
RUN claude plugin marketplace add /opt/ai-plugins && claude plugin install ndf@ai-plugins && ndf --version \
  && ln -s .claude/ndf/shared/claude.json "$HOME/.claude.json.link" && rm -rf "$HOME/.claude.json" "$HOME/.claude/backups" && mv "$HOME/.claude.json.link" "$HOME/.claude.json" \
  && git config --global credential.https://github.com.helper '!gh auth git-credential'
COPY tmux.conf /etc/tmux.conf
# nd ランタイムの配布物は入れない。コンテナを起動するたびに、nd ランタイムが今の版を /opt/nd-session/nd-runtime.mjs へ置く
COPY session.sh nd-relay-container-setup.sh /opt/nd-session/
COPY --from=code-server /opt/code-server /opt/code-server
WORKDIR /work
ENTRYPOINT []
CMD ["sleep", "infinity"]
