# blockbench-headless

A container image that runs the headless mode of the [Blockbench MCP plugin](https://github.com/jasonjgardner/blockbench-mcp-plugin) as an MCP server over Streamable HTTP. An MCP client can use it to create, edit, validate, export and render [Blockbench](https://www.blockbench.net/) `.bbmodel` files without the Blockbench app.

Rendering runs in software with Mesa lavapipe, so it needs no GPU. Everything is installed in the image, so nothing is downloaded at runtime.

The image contains:

- the plugin at v1.11.0, unmodified, with the packages its renderer needs
- [supergateway](https://github.com/supercorp-ai/supergateway) 4.5.0, which puts the plugin's stdio server behind HTTP
- Node 24, Bun and Mesa 25 on Debian trixie

It is built for `linux/amd64` only.

## Run it

```bash
mkdir -p models
docker run --rm --user "$(id -u):0" \
  -p 127.0.0.1:7003:7003 -e BB_HOST=0.0.0.0 \
  -v "$PWD/models:/models" \
  ghcr.io/rubik-cube-man/blockbench-headless:latest
```

The MCP endpoint is `http://127.0.0.1:7003/mcp`. For example, in Claude Code:

```bash
claude mcp add --transport http blockbench-headless http://127.0.0.1:7003/mcp
```

The server listens on `127.0.0.1` inside the container by default, which suits a sidecar whose clients share its network namespace. Publishing a port needs `BB_HOST=0.0.0.0`, as above. There is no authentication by default: anyone who can reach the port can read and write the models. Set `SUPERGATEWAY_API_KEY` to require a key, sent as `Authorization: Bearer <key>`.

Images are tagged `sha-<first 12 characters of the commit>` and `latest`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `BB_HOST` | `127.0.0.1` | Address to listen on |
| `BB_PORT` | `7003` | Port to listen on |
| `BB_ROOT` | `/models` | Folder the server may read and write (the plugin's `--root`) |
| `BB_EXTRA_ARGS` | empty | More plugin options, such as `--root /other --render-concurrency 1`. A shell parses this value, so never fill it from untrusted input. |
| `BB_SESSION_TIMEOUT_MS` | `1800000` | Idle time after which a session and its process end |
| `BB_LOG_LEVEL` | `none` | supergateway's log level: `none`, `info` or `debug` |
| `LP_NUM_THREADS` | `4` | Threads lavapipe uses per render |

## User and file system

The image runs as any UID with group 0, which is how OpenShift starts containers. It works with a read-only root file system and no capabilities, as long as `/tmp` and `/models` are writable.

## Kubernetes

The server listens on `127.0.0.1`, so an `httpGet` probe cannot reach it. Use an exec probe. The image has no curl, but it has Node:

```yaml
readinessProbe:
  exec:
    command:
      - node
      - -e
      - "fetch('http://127.0.0.1:7003/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
```

## Limits

**Memory depends on the render size.** Any client can ask for up to 4096 x 4096 pixels, and the server has no option to lower that. Size the memory limit for the largest render you allow. Measured with a small model and 4 render threads:

| Render | Peak memory | Time |
|---|---|---|
| 768 x 768 | 0.5 GB | 1.2 s |
| 2048 x 2048 | 1.4 GB | 2.2 s |
| 4096 x 4096 | 4.3 GB | 5.9 s |

These figures include the server itself, which uses about 100 MB when idle plus about 60 MB per open session. Each session can run two renders at once, unless you pass `--render-concurrency 1`.

**Logging is off by default.** At `info`, supergateway logs every MCP message, including each rendered PNG as base64. `none` also hides errors, so switch to `info` to debug.

**Renders pile up in `/tmp`.** A render without an `output` path stays there until the container is removed. Put a size limit on that volume.

**Bedrock geometry can lose its name.** For a model without a `model_identifier`, which includes new ones from `bbmodel_create`, `bbmodel_export_bedrock_geometry` in v1.11.0 writes the identifier `geometry.` with nothing after it. Pass `identifier` in the call.

**Thin colored lines can appear along some edges** in renders, where faces use neighboring regions of one texture. It is not known whether a GPU would draw them too.

## Build and test it locally

```bash
docker buildx build --load -f Containerfile -t blockbench-headless .
test/smoke.sh blockbench-headless
```

The smoke test starts the image without network access, creates a model and renders it.

The base image must have a recent Mesa. Dawn, the WebGPU implementation the renderer uses, rejects the lavapipe in Debian bookworm (Mesa 22.3.6).

## Credits and license

The work is done by the [Blockbench MCP plugin](https://github.com/jasonjgardner/blockbench-mcp-plugin) by Jason J. Gardner, for [Blockbench](https://github.com/JannisX11/blockbench) by JannisX11 and contributors. This repository only packages it and is not affiliated with either project.

Licensed under the [GPL-3.0](LICENSE), like the plugin. The image includes the plugin's source in `/opt/blockbench-mcp`. The other software in the image keeps its own licenses.
