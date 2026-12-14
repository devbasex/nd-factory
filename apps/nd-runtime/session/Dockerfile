# 土台のイメージに、版を決めた Claude Code と NDF を重ねる層。セッションの間で共有する。
# /work の中身は、セッションのボリュームを最初にマウントしたときに Docker が写す
ARG BASE
FROM ${BASE}
ARG CLAUDE_CODE_VERSION
ARG NDF_COMMIT
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV HOME=/work/.nd/home LANG=C.UTF-8 DOCKER_HOST=unix:///work/.nd/run/docker.sock DISABLE_AUTOUPDATER=1
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && rm -rf "$HOME" \
  && git init -q /opt/ai-plugins && cd /opt/ai-plugins \
  && git fetch -q --depth 1 https://github.com/devbasex/ai-plugins.git "${NDF_COMMIT}" && git checkout -q FETCH_HEAD \
  && ln -s /opt/ai-plugins/plugins/ndf/bin/ndf /usr/local/bin/ndf \
  && install -d -o node -g node /work /work/.nd /work/.nd/run "$HOME" "$HOME"/{.claude,.claude/ndf,.claude/ndf/accounts,.claude/ndf/shared,.codex,.config,.config/gh,.local,.local/share,.local/share/kiro-cli}
USER node
RUN claude plugin marketplace add /opt/ai-plugins && claude plugin install ndf@ai-plugins && ndf --version \
  && ln -s .claude/ndf/shared/claude.json "$HOME/.claude.json.link" && rm -rf "$HOME/.claude.json" "$HOME/.claude/backups" && mv "$HOME/.claude.json.link" "$HOME/.claude.json" \
  && git config --global credential.https://github.com.helper '!gh auth git-credential'
COPY session.sh nd-relay-container-setup.sh nd-runtime.mjs /opt/nd-session/
WORKDIR /work
ENTRYPOINT []
CMD ["sleep", "infinity"]
