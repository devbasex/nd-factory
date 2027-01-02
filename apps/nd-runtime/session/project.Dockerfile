# プロジェクトのイメージの仕上げの段（docs/nd-factory/detail/project-images.md の「守り」）。プロジェクトの Dockerfile（主リポジトリの .ndf/session.Dockerfile）を
# 組み立てたイメージの上に重ね、プロジェクトの Dockerfile が変えた USER・ENTRYPOINT・ENV・/opt/nd-session を、層（Dockerfile）の終わりと同じものへ戻す
ARG PROJECT
FROM ${PROJECT}
USER root
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ENV HOME=/work/.nd/home LANG=C.UTF-8 DOCKER_HOST=unix:///work/.nd/run/docker.sock DISABLE_UPDATES=1 CLAUDE_CODE_NO_FLICKER=0 CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1
COPY clis.sh kiro.sh gwscli.sh nd-connect.sh session.sh nd-relay-container-setup.sh /opt/nd-session/
RUN install -m 755 /opt/nd-session/kiro.sh /usr/local/bin/kiro-cli && rm -f /usr/local/bin/gwscli && install -m 755 /opt/nd-session/gwscli.sh /usr/local/bin/gwscli && install -m 755 /opt/nd-session/nd-connect.sh /usr/local/bin/nd-connect
COPY tmux.conf /etc/tmux.conf
USER node
WORKDIR /work
ENTRYPOINT []
CMD ["sleep", "infinity"]
