# ---- build ----
FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY skills ./skills
COPY knowledge ./knowledge
RUN pnpm --filter @arnexbrain/web build && pnpm --filter @arnexbrain/server build
RUN pnpm --filter @arnexbrain/server --prod --legacy deploy /out/server

# ---- embedding models ----
# Separate layer, so a code change does not download the models again (bge-m3 is about 570 MB).
# The onnx file comes last: if it is there, the model is complete. A failed download does not
# stop the build; the server tries again at run time into HF_HOME.
# EMBED_MODELS is a space separated list; empty means no model is baked into the image.
FROM node:22-bookworm-slim AS models
ARG EMBED_MODELS="Xenova/bge-m3 Xenova/multilingual-e5-small"
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /models && for m in $EMBED_MODELS; do \
      ( mkdir -p "/models/$m/onnx" && cd "/models/$m" \
        && for f in config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do \
             curl -fsSL --retry 3 -o "$f.part" "https://huggingface.co/$m/resolve/main/$f" && mv "$f.part" "$f" || exit 1; done \
      ) || { echo "[model] could not download $m; the server will try at run time"; rm -rf "/models/$m"; }; \
    done

# ---- runtime ----
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8787 \
    PYTHONDONTWRITEBYTECODE=1 \
    DATA_DIR=/app/data \
    RUNTIME_DIR=/app/runtime \
    HF_HOME=/app/runtime/huggingface
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /app/data /app/runtime && chown -R node:node /app
# Codex CLI (pinned): the image skill and the brain's ChatGPT provider run through it with a
# ChatGPT subscription. The login and the gallery live under RUNTIME_DIR; sign-in happens in the
# panel with a device code. WITH_CODEX=0 leaves it out.
ARG WITH_CODEX=1
ARG CODEX_VERSION=0.159.0
RUN if [ "$WITH_CODEX" = "1" ]; then \
      npm install -g --no-fund --no-audit @openai/codex@${CODEX_VERSION} \
      && npm cache clean --force \
      && codex --version; \
    fi
WORKDIR /app
COPY --from=build --chown=node:node /out/server/node_modules ./apps/server/node_modules
COPY --from=build --chown=node:node /out/server/package.json ./apps/server/package.json
COPY --from=build --chown=node:node /app/apps/server/dist ./apps/server/dist
COPY --from=build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --chown=node:node skills ./skills
COPY --chown=node:node knowledge ./knowledge
# Semantic search models are baked into the image, so the server does not depend on
# Hugging Face at run time. The prefetch step fills in what is missing and loads each model once.
ENV ARNEX_MODEL_DIR=/app/models
ARG EMBED_MODELS="Xenova/bge-m3 Xenova/multilingual-e5-small"
COPY --from=models --chown=node:node /models /app/models
RUN if [ -n "$EMBED_MODELS" ]; then \
      ARNEX_PREFETCH_MODELS="$EMBED_MODELS" node apps/server/dist/memory/prefetch.js \
      || echo "[model] not ready at build time; the server will try at run time"; \
    fi \
 && chown -R node:node /app/models
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -fsS http://127.0.0.1:8787/healthz || exit 1
# V8 heap limit: the default (about 1.5 GB) is too low for the boot backup of a large store.
# ARNEX_HEAP_MB sets it; the installer picks a value that fits the host.
CMD ["sh", "-c", "exec node --max-old-space-size=${ARNEX_HEAP_MB:-3072} apps/server/dist/index.js"]
