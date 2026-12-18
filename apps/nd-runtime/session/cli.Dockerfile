# セッションのイメージに、クラウドの CLI（aws・gcloud）を重ねる層（docs/nd-factory/detail/machines.md の「クラウドの CLI の層」）。
# 要るセッションにだけ使い、入れる CLI は --target で選ぶ（名前は session-image.ts の cliImage が決める）。
# 取り出す段は、めったに変わらない土台（TOOLS）から作り、nd ランタイムの版が替わっても取り直さない。配布物は、CPU ごとに決めた SHA-256 と照合する。
# curl の進み具合は消さない。出力が 120 秒無いと、nd ランタイムが組み立てを止めるため
ARG TOOLS
ARG BASE
FROM ${TOOLS} AS aws-files
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG AWS_CLI_VERSION
ARG AWS_CLI_SHA256_AARCH64
ARG AWS_CLI_SHA256_X86_64
RUN case "$(uname -m)" in aarch64) sha256=$AWS_CLI_SHA256_AARCH64 ;; x86_64) sha256=$AWS_CLI_SHA256_X86_64 ;; *) echo "AWS CLI の無い CPU: $(uname -m)" >&2 && exit 1 ;; esac \
  && curl -fLo /tmp/aws.zip "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m)-${AWS_CLI_VERSION}.zip" \
  && echo "$sha256  /tmp/aws.zip" | sha256sum -c - \
  && mkdir -p /out/opt /out/usr/local/bin && unzip -q /tmp/aws.zip -d /tmp && mv /tmp/aws/dist /out/opt/aws-cli \
  && ln -s /opt/aws-cli/aws /out/usr/local/bin/aws && /out/opt/aws-cli/aws --version

FROM ${TOOLS} AS gcloud-files
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG GCLOUD_CLI_VERSION
ARG GCLOUD_CLI_SHA256_AARCH64
ARG GCLOUD_CLI_SHA256_X86_64
# 更新の確かめは止める。イメージの中のファイルは、セッションの利用者には書き換えられない
RUN case "$(uname -m)" in aarch64) cpu=arm sha256=$GCLOUD_CLI_SHA256_AARCH64 ;; x86_64) cpu=x86_64 sha256=$GCLOUD_CLI_SHA256_X86_64 ;; *) echo "gcloud の無い CPU: $(uname -m)" >&2 && exit 1 ;; esac \
  && curl -fLo /tmp/gcloud.tar.gz "https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-${GCLOUD_CLI_VERSION}-linux-${cpu}.tar.gz" \
  && echo "$sha256  /tmp/gcloud.tar.gz" | sha256sum -c - \
  && mkdir -p /out/opt /out/usr/local/bin && tar -xzf /tmp/gcloud.tar.gz -C /out/opt --no-same-owner \
  && ln -s /opt/google-cloud-sdk/bin/{gcloud,gsutil,bq} /out/usr/local/bin/ \
  && /out/opt/google-cloud-sdk/bin/gcloud config set --installation component_manager/disable_update_check true \
  && /out/opt/google-cloud-sdk/bin/gcloud --version

FROM ${BASE} AS aws
COPY --from=aws-files /out/ /

FROM ${BASE} AS gcloud
COPY --from=gcloud-files /out/ /

FROM aws AS aws-gcloud
COPY --from=gcloud-files /out/ /
