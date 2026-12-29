# blockbench-headless

A container image that runs the headless mode of the [Blockbench MCP plugin](https://github.com/jasonjgardner/blockbench-mcp-plugin) as an MCP server over Streamable HTTP. An MCP client can use it to create, edit, validate, export and render [Blockbench](https://www.blockbench.net/) models without the Blockbench app. It can also import Bedrock geometry, textures and animations, so a repository can keep those and no `.bbmodel` files.

Rendering runs in software with Mesa lavapipe, so it needs no GPU. Everything is installed in the image, so nothing is downloaded at runtime.

The image contains:

- the plugin at v1.11.0 with [a few patches](#changes-to-the-plugin), and the packages its renderer needs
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

## Working with Bedrock files in git

Keep the `.geo.json`, the texture PNGs and the animation JSON in git. Do not commit `.bbmodel` files: they are only this server's working copy, and importing makes a new one in milliseconds.

The server does not need to see the repository. Every file can travel inside the tool calls:

1. **Import.** Send the geometry as JSON text and each texture as a data URL. Then add the animations, if there are any.

   ```json
   {"name": "bbmodel_import_bedrock_geometry", "arguments": {
     "geometry": "{\"format_version\": \"1.12.0\", \"minecraft:geometry\": [...]}",
     "textures": ["data:image/png;base64,iVBORw0..."],
     "output": "lamp.bbmodel"}}
   {"name": "bbmodel_import_bedrock_animation", "arguments": {
     "file": "lamp.bbmodel",
     "animation": "{\"format_version\": \"1.8.0\", \"animations\": {...}}"}}
   ```

   Read `skipped` and `notes` in the result. They list what an export will not give back.
2. **Edit and look.** Use `bbmodel_edit`, then `bbmodel_render` or `bbmodel_contact_sheet`. Every image is at most 512 x 512 px, which is usually enough to judge a model. Use another `view` to see more.
3. **Take the results back** and write them to the repository:
   - `bbmodel_export_bedrock_geometry` and `bbmodel_export_bedrock_animation` return the JSON. If you also pass `output`, add `return_content: true`.
   - `bbmodel_export_texture` returns a texture as a PNG data URL. It is only needed if you changed the texture.

**The container forgets everything** when it stops, unless `/models` is a volume that outlives it. Export before you finish, and import again the next time.

`geometry`, `textures` and `animation` also accept paths below `BB_ROOT`, for setups where the files are mounted. One request can be at most 4 MB, and base64 makes a PNG a third larger. Send further textures with `bbmodel_add_texture`.

### What changes on a round trip

An unedited model keeps its bones, cubes, UVs, locators and keyframes. These things can differ from the original file:

- **Layout:** the exporter puts each number of a list on its own line and may order keys differently. Format the JSON the way your repository does before you commit, or the diff covers the whole file.
- **`format_version`** is chosen from the features in use (1.12.0, 1.16.0 or 1.21.0). Put your file's own version back if you want to keep it.
- **Visible bounds** grow if the cubes do not fit in them, as in Blockbench. They never shrink.
- **Several geometries in one file:** `identifier` picks one, and the export contains only that one. Put it back next to the others.
- **Bones** are ordered with children after their parents. A parent that is not in the file is dropped, and `notes` says so.
- **`mirror` and `inflate` on a bone** move to its cubes, unless the model uses box UV, where `mirror` stays on the bone.
- **Animations:** times and lengths are rounded to 4 decimals. A channel with one keyframe is written as its plain value. `loop: false` and empty objects are left out.

Not supported: `poly_mesh` (Blockbench cannot read it either), `item_display_transforms`, exporting `texture_meshes`, and animation controllers. All faces get the first texture. Use `assign_texture` in `bbmodel_edit` for models with several.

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

**Renders are limited to 512 x 512 pixels**, and so is each contact sheet view. A larger request fails with an error that names the limit. To change the limits, build the image with other values, up to 4096:

```bash
docker buildx build --load -f Containerfile -t blockbench-headless \
  --build-arg MAX_RENDER_PX=2048 --build-arg MAX_SHEET_PX=1024 .
```

Size the memory limit for the largest render. Measured with one session and 4 render threads, with a model of 159 cubes for the first three rows and a small one for the others:

| Render | Peak memory | Time |
|---|---|---|
| 512 x 512 | 0.6 GB | 1.2 s |
| Contact sheet, 6 views of 512 x 512 | 0.6 GB | 1.7 s |
| 1024 x 1024 (needs a custom build) | 0.7 GB | 1.3 s |
| 2048 x 2048 (needs a custom build) | 1.4 GB | 2.2 s |
| 4096 x 4096 (needs a custom build) | 4.3 GB | 5.9 s |

These figures include the server itself, which uses about 100 MB when idle plus 60 to 80 MB per open session. Each session can run two renders at once, unless you pass `--render-concurrency 1`.

**Logging is off by default.** At `info`, supergateway logs every MCP message, including each rendered PNG as base64. `none` also hides errors, so switch to `info` to debug.

**Renders pile up in `/tmp`.** A render without an `output` path stays there until the container is removed. Put a size limit on that volume.

**Bedrock geometry can lose its name.** Imported models keep theirs. For a model whose `model_identifier` is empty, as in new ones from `bbmodel_create`, `bbmodel_export_bedrock_geometry` in v1.11.0 writes the identifier `geometry.` with nothing after it. Pass `identifier` in the call.

**Thin colored lines can appear along some edges** in renders, where faces use neighboring regions of one texture. It is not known whether a GPU would draw them too.

## Build and test it locally

```bash
docker buildx build --load -f Containerfile -t blockbench-headless .
test/smoke.sh blockbench-headless
```

The build applies the patches and runs the plugin's headless tests. It stops if a patch does not apply or a test fails. The smoke test starts the image without network access, creates and renders a model, sends Bedrock files in and compares what comes back.

The base image must have a recent Mesa. Dawn, the WebGPU implementation the renderer uses, rejects the lavapipe in Debian bookworm (Mesa 22.3.6).

## Changes to the plugin

The build applies the files in [`patches/`](patches) to the pinned commit, in order:

| Patch | Change |
|---|---|
| 0001 | Adds `bbmodel_import_bedrock_geometry` |
| 0002 | Adds `bbmodel_import_bedrock_animation`. The animation export now also writes what it left out: effects, timeline, `relative_to`, blend weight, delays and overrides. Like Blockbench, it writes numbers as numbers and a lone keyframe as its value. |
| 0003 | Adds `return_content` to the Bedrock exports and the tool `bbmodel_export_texture`. Bedrock exports round numbers to 5 decimals, like Blockbench. |
| 0004 | Limits the render size |

To change one, check out the plugin at the commit in the `Containerfile`, apply the patches with `git am`, edit, and write them again with `git format-patch`.

## Credits and license

The work is done by the [Blockbench MCP plugin](https://github.com/jasonjgardner/blockbench-mcp-plugin) by Jason J. Gardner, for [Blockbench](https://github.com/JannisX11/blockbench) by JannisX11 and contributors. The Bedrock importers in `patches/` are ported from Blockbench's own Bedrock codecs. This repository is not affiliated with either project.

Licensed under the [GPL-3.0](LICENSE), like the plugin. The image includes the plugin's source in `/opt/blockbench-mcp`. The other software in the image keeps its own licenses.
