# 土台のイメージに、版を決めた Codex・Kiro・Claude Code の CLI と NDF と code-server を重ねる層。セッションの間で共有する。
# /work の中身は、セッションのボリュームを最初にマウントしたときに Docker が写す
ARG BASE
# セッションのエディターの code-server（docs/nd-factory/detail/machines.md の「配り方とメモリ」）。配布元のファイルを、CPU ごとに決めた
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
# 全画面の表示を使わない。使うかを聞く選択画面が会話の入力を塞ぐため（#764）
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV HOME=/work/.nd/home LANG=C.UTF-8 DOCKER_HOST=unix:///work/.nd/run/docker.sock DISABLE_AUTOUPDATER=1 CLAUDE_CODE_NO_FLICKER=0 CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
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
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && rm -rf "$HOME" \
  && git init -q /opt/ai-plugins && cd /opt/ai-plugins \
  && git fetch -q --depth 1 https://github.com/devbasex/ai-plugins.git "${NDF_COMMIT}" && git checkout -q FETCH_HEAD \
  && ln -s /opt/ai-plugins/plugins/ndf/bin/ndf /usr/local/bin/ndf \
  && install -d -o node -g node /nd-exchange /work /work/.nd /work/.nd/run "$HOME" "$HOME"/{.claude,.claude/ndf,.claude/ndf/accounts,.claude/ndf/shared,.codex,.config,.config/gh,.local,.local/share,.local/share/kiro-cli}
USER node
RUN claude plugin marketplace add /opt/ai-plugins && claude plugin install ndf@ai-plugins && ndf --version \
  && ln -s .claude/ndf/shared/claude.json "$HOME/.claude.json.link" && rm -rf "$HOME/.claude.json" "$HOME/.claude/backups" && mv "$HOME/.claude.json.link" "$HOME/.claude.json" \
  && git config --global credential.https://github.com.helper '!gh auth git-credential'
COPY tmux.conf /etc/tmux.conf
COPY session.sh nd-relay-container-setup.sh nd-runtime.mjs /opt/nd-session/
COPY --from=code-server /opt/code-server /opt/code-server
WORKDIR /work
ENTRYPOINT []
CMD ["sleep", "infinity"]
