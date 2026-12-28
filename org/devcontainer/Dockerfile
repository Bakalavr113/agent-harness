# A container where the agent works with the rules of the organisation. Written for this harness;
# the reference of Anthropic, with a firewall, is https://code.claude.com/docs/en/devcontainer
FROM node:22-bookworm

# bubblewrap and socat: the sandbox of Claude Code and the one around the checks
RUN apt-get update \
	&& apt-get install -y --no-install-recommends bubblewrap socat git jq ripgrep \
	&& rm -rf /var/lib/apt/lists/*

# a fixed version; the harness needs 2.1.295 or later, before it a guard that hangs lets the action go on
ARG CLAUDE_CODE_VERSION=2.1.352
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force

# owned by root: neither the agent nor the developer in the container can change it
COPY managed-settings.json /etc/claude-code/managed-settings.json
RUN chmod 755 /etc/claude-code && chmod 644 /etc/claude-code/managed-settings.json

RUN mkdir -p /workspace /home/node/.claude && chown node:node /workspace /home/node/.claude
USER node
WORKDIR /workspace
