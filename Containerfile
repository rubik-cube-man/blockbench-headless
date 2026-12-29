# Blockbench MCP plugin, headless mode, behind supergateway (Streamable HTTP).
# Renders in software with Mesa lavapipe, so no GPU is needed. x86_64 only.
#
# Build context: this folder (needs entrypoint.sh, locks/ and patches/).

# trixie, not bookworm: Dawn rejects the lavapipe of bookworm (Mesa 22.3.6):
# "Vulkan shaderUniform*ArrayDynamicIndexing required". Mesa 25 in trixie works.
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
ARG BUN_IMAGE=docker.io/oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61

FROM ${BUN_IMAGE} AS bun

# ---- source: the plugin with this repository's patches ----------------------
FROM ${NODE_IMAGE} AS source
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends patch

# Plugin v1.11.0, pinned to its commit.
ARG PLUGIN_COMMIT=e6d0faeb2cee251b9ef2f9e99fe70c0a3cdeedbb
ADD https://codeload.github.com/jasonjgardner/blockbench-mcp-plugin/tar.gz/${PLUGIN_COMMIT} /tmp/plugin.tar.gz
COPY patches/ /tmp/patches/
WORKDIR /opt/blockbench-mcp
# A patch that does not apply exactly stops the build.
RUN tar -xzf /tmp/plugin.tar.gz --strip-components=1 \
 && for patch in /tmp/patches/*.patch; do \
      echo "Applying $(basename "$patch")"; \
      patch -p1 --forward --fuzz=0 < "$patch" || exit 1; \
    done

# Render limits in pixels: the width and height of a render, and of each contact sheet view.
ARG MAX_RENDER_PX=1024
ARG MAX_SHEET_PX=512
RUN set -eu; \
    for limit in "MAX_RENDER_PX=$MAX_RENDER_PX" "MAX_SHEET_PX=$MAX_SHEET_PX"; do \
      name=${limit%%=*}; value=${limit#*=}; \
      case $value in ''|0*|*[!0-9]*) echo "$name must be a whole number, not '$value'" >&2; exit 1;; esac; \
      if [ "$value" -lt 64 ] || [ "$value" -gt 4096 ]; then echo "$name must be between 64 and 4096" >&2; exit 1; fi; \
      sed -i "s/^export const $name = [0-9]*;/export const $name = $value;/" headless/render/limits.ts; \
      grep -qx "export const $name = $value;" headless/render/limits.ts; \
    done; \
    if [ "$MAX_SHEET_PX" -gt "$MAX_RENDER_PX" ]; then echo "MAX_SHEET_PX must not exceed MAX_RENDER_PX" >&2; exit 1; fi

# ---- test: the plugin's headless tests, which need its development packages --
FROM source AS test
RUN bun install --frozen-lockfile --ignore-scripts && bun test headless && touch /tmp/passed

# ---- build: plugin, render engine and supergateway -------------------------
FROM source AS build
# Nothing uses this file. It makes the build wait for the tests, and fail with them.
COPY --from=test /tmp/passed /tmp/passed
RUN bun install --frozen-lockfile --production --ignore-scripts \
 # The image brings its own Bun, so drop the copies the `bun` npm package installs.
 && rm -rf node_modules/bun node_modules/@oven node_modules/.bin/bun node_modules/.bin/bunx \
           docs benchmarks tests releases

# Render engine. Upstream commits no lockfile but uses one (`npm ci`) when it lies
# beside headless/package.json. The install stamp hashes the manifest's absolute path,
# so build it at the path it runs from, or the first render reinstalls it.
COPY locks/render/package-lock.json /opt/blockbench-mcp/headless/package-lock.json
ENV BB_RENDER_HOME=/opt/bb-render
RUN cd /opt/blockbench-mcp \
 && bun -e 'const { prepareRenderRuntime } = await import("/opt/blockbench-mcp/headless/render/runtime.ts"); console.log(await prepareRenderRuntime({ log: console.log }));' \
 # Dawn ships binaries for every platform; keep linux-x64.
 && find /opt/bb-render/node_modules/webgpu/dist -name '*.node' ! -name 'linux-x64*' -delete \
 && find /opt/bb-render/node_modules/webgpu/dist \( -name '*.dll' -o -name '*.dylib' \) -delete

COPY locks/supergateway/ /opt/supergateway/
RUN cd /opt/supergateway && npm ci --omit=dev --no-audit --no-fund

# Readable by any UID.
RUN chmod -R a+rX /opt/blockbench-mcp /opt/bb-render /opt/supergateway

# ---- runtime ----------------------------------------------------------------
FROM ${NODE_IMAGE}

# Software Vulkan (lavapipe). The hardware drivers in the same package are not needed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends mesa-vulkan-drivers libvulkan1 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
 && rm -f $(ls /usr/lib/x86_64-linux-gnu/libvulkan_*.so | grep -v libvulkan_lvp.so) \
 && find /usr/share/vulkan/icd.d -name '*.json' ! -name 'lvp_icd*' -delete

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /opt/blockbench-mcp /opt/blockbench-mcp
COPY --from=build /opt/bb-render /opt/bb-render
COPY --from=build /opt/supergateway /opt/supergateway
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh

# BB_LOG_LEVEL: at "info" supergateway logs every MCP message, rendered PNGs included.
# VK_DRIVER_FILES is the current name, VK_ICD_FILENAMES the one older loaders read.
ENV NODE_ENV=production \
    HOME=/tmp/home \
    BB_HOST=127.0.0.1 \
    BB_PORT=7003 \
    BB_ROOT=/models \
    BB_EXTRA_ARGS="" \
    BB_SESSION_TIMEOUT_MS=1800000 \
    BB_LOG_LEVEL=none \
    LP_NUM_THREADS=4 \
    MESA_SHADER_CACHE_MAX_SIZE=64M \
    BB_RENDER_HOME=/opt/bb-render \
    VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json \
    VK_ICD_FILENAMES=/usr/share/vulkan/icd.d/lvp_icd.json

LABEL org.opencontainers.image.source="https://github.com/rubik-cube-man/blockbench-headless" \
      org.opencontainers.image.description="Headless Blockbench MCP server over Streamable HTTP, with software rendering (no GPU)" \
      org.opencontainers.image.licenses="GPL-3.0-only"

# Arbitrary UID, group 0 (OpenShift).
RUN mkdir -p /models /tmp/home && chgrp 0 /models /tmp/home && chmod 2775 /models && chmod 0775 /tmp/home
WORKDIR /models
USER 1000:0
EXPOSE 7003
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
