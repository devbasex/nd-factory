# セッションのイメージに、クラウドの CLI（aws・gcloud）を重ねる層（docs/nd-factory/detail/session-images.md の「クラウドの CLI の層」）。
# 要るセッションにだけ使い、入れる CLI は --target で選ぶ（名前は session-image.ts の cliImage が決める）。
# 取り出す段は TOOLS（PC に土台があれば土台、置き場から取った層なら層）から作る。配布物は、組み立てた時点の最新の版を、配布元の署名か要約値と照合する。
# curl の進み具合は消さない。出力が 120 秒無いと、nd ランタイムが組み立てを止めるため
ARG TOOLS
ARG BASE
FROM ${TOOLS} AS aws-files
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
# AWS CLI は、配布元が配布物と並べて出す署名を、AWS CLI の公開鍵（フィンガープリントで選び、鍵サーバーから取る）で照合する
RUN signer=FB5DB77FD5C118B80511ADA8A6310ACC4672475C && zip="https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" \
  && curl -fLo /tmp/aws.zip "$zip" && curl -fsSLo /tmp/aws.zip.sig "$zip.sig" \
  && curl -fsSL "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x$signer" | sed -e '1,/^\s*$/d' -e '/^=/,$d' | base64 -d > /tmp/aws.gpg \
  && gpgv --status-fd 1 --keyring /tmp/aws.gpg /tmp/aws.zip.sig /tmp/aws.zip 2> /dev/null | grep "^\[GNUPG:\] VALIDSIG .* $signer\$" > /dev/null \
  && mkdir -p /out/opt /out/usr/local/bin && unzip -q /tmp/aws.zip -d /tmp && mv /tmp/aws/dist /out/opt/aws-cli \
  && ln -s /opt/aws-cli/aws /out/usr/local/bin/aws && /out/opt/aws-cli/aws --version

FROM ${TOOLS} AS gcloud-files
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
# Google Cloud CLI は、配布元の最新の版（rapid の版の一覧）を、配布元の置き場（cloud-sdk-release）が返す MD5 と照合する。
# 更新の確かめは止める。イメージの中のファイルは、セッションの利用者には書き換えられない
RUN case "$(uname -m)" in aarch64) cpu=arm ;; x86_64) cpu=x86_64 ;; *) echo "gcloud の無い CPU: $(uname -m)" >&2 && exit 1 ;; esac \
  && version=$(curl -fsSL https://dl.google.com/dl/cloudsdk/channels/rapid/components-2.json | jq -er .version) \
  && name="google-cloud-cli-${version}-linux-${cpu}.tar.gz" \
  && md5=$(curl -fsSL "https://storage.googleapis.com/storage/v1/b/cloud-sdk-release/o/${name}" | jq -er .md5Hash | base64 -d | od -An -tx1 | tr -d ' \n') \
  && curl -fLo /tmp/gcloud.tar.gz "https://storage.googleapis.com/cloud-sdk-release/${name}" \
  && echo "$md5  /tmp/gcloud.tar.gz" | md5sum -c - \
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
