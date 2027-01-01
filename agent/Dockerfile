ARG NODE_IMAGE=node:20.20.2-bookworm-slim
ARG RUST_IMAGE=rust:1.88-bookworm
FROM ${RUST_IMAGE} AS executor-builder

WORKDIR /executor
COPY executor/Cargo.toml executor/Cargo.lock ./
COPY executor/src ./src
RUN cargo build --release --locked

FROM ${NODE_IMAGE}

ARG CODEX_CLI_VERSION=0.142.3
ARG CODEX_TASK_CLI_VERSION=0.116.0
ARG AWS_CLI_VERSION=2.34.46
ARG GH_CLI_VERSION=2.92.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git jq curl unzip ca-certificates \
    python3 python3-pip python3-venv python3-pytest python3-tk python-is-python3 xvfb \
  && rm -rf /var/lib/apt/lists/*

# Install AWS CLI v2 (needed for S3 artifact uploads)
RUN curl -sf "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_CLI_VERSION}.zip" -o /tmp/awscliv2.zip \
  && unzip -q /tmp/awscliv2.zip -d /tmp \
  && /tmp/aws/install \
  && rm -rf /tmp/awscliv2.zip /tmp/aws

# Install gh CLI
RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tar.gz \
  && tar -xzf /tmp/gh.tar.gz -C /tmp \
  && install -m 0755 "/tmp/gh_${GH_CLI_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_CLI_VERSION}_linux_amd64"

# Install Codex CLI
RUN npm install -g "@openai/codex@${CODEX_CLI_VERSION}" \
  && npm install --prefix /opt/codex-task --no-save --ignore-scripts \
    "@openai/codex@${CODEX_TASK_CLI_VERSION}" \
  && ln -s /opt/codex-task/node_modules/.bin/codex /usr/local/bin/codex-task

# Install the headless custom executor used by the main agent task.
COPY --from=executor-builder /executor/target/release/agent-executor /usr/local/bin/agent-executor

RUN useradd --create-home --shell /bin/bash agent \
  && mkdir -p /work \
  && chown -R agent:agent /work /home/agent

WORKDIR /work

# Copy shared libraries
COPY lib/common.sh /lib/common.sh
COPY lib/checks.mjs /lib/checks.mjs
COPY lib/merge-gate.cjs /lib/merge-gate.cjs
COPY lib/feedback.sh /lib/feedback.sh
COPY lib/orchestrate-lint.sh /lib/orchestrate-lint.sh
COPY lib/lint-loop.sh /lib/lint-loop.sh
RUN chmod +x /lib/common.sh /lib/orchestrate-lint.sh /lib/lint-loop.sh

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER agent

ENTRYPOINT ["/entrypoint.sh"]
