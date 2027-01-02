FROM node:20-slim
# ffmpeg re-encodes a voice clip too large for Groq's upload cap (see /api/voice-command)
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
# Claude Code, for the end check on a streamed watch command (lib/liveend.js, lib/fastmodel.js), on the
# subscription through the CLAUDE_CODE_OAUTH_TOKEN secret (ANTHROPIC_API_KEY when it is at its limit). deploy.sh passes the newest release, so this
# layer rebuilds whenever one ships.
ARG CLAUDE_CODE_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}
WORKDIR /app
COPY package.json package-lock.json* ./
# dev deps too: esbuild bundles the client below, then gets pruned back out
RUN npm install
# Everything in server/ that .dockerignore does not exclude, so a new directory ships without anyone
# having to list it here.
COPY . .
# Build the client here rather than committing public/dist, so the bundle a machine serves can never
# be stale against the source it was built from — no one has to remember to rebuild before deploying.
# `check` fails the build on a name nothing defines, which the bundler passes and a page throws on when used.
RUN npm run check && npm run build && npm prune --omit=dev
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
