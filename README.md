# SillyTavern-Plugin-LocalShell

SillyTavern server plugin providing sandboxed per-character Linux shell execution via [`bubblewrap`](https://github.com/containers/bubblewrap) (`bwrap`), with progressive-disclosure `SKILL.md` discovery and per-character `bootstrap.sh` execution.

Pair with the companion frontend extension: [SillyTavern-Extension-LocalShell](https://github.com/ZhenyaPav/SillyTavern-Extension-LocalShell).

## Features
- **Sandboxed via `bubblewrap`**: Runs in unprivileged mount/PID/IPC/UTS namespaces (optional `--unshare-net`). Your host `~`, `~/.ssh`, and unmounted paths are invisible.
- **Per-character persistent homes**: Each character gets `homesRoot/chars/<char>` mounted RW at `/home/<char>` (`$HOME`), supporting user-space package managers (`pip`, `uv`, `npm`, etc.) without `sudo`.
- **Group chat modes**:
  - `char-and-shared` (default): speaking character keeps `/home/<char>` (RW) plus a shared group workspace at `/shared` (RW).
  - `group-only`: shared `/home/<group>` (RW).
  - `char-only`: only `/home/<char>` (RW).
- **Skills (`SKILL.md`)**: Scans global `homesRoot/skills/*/SKILL.md` (mounted RO at `/skills`) and personal `homesRoot/chars/<char>/skills/*/SKILL.md` (character overrides global). Parses YAML `name` + `description` frontmatter only.
- **Bootstrap hook**: `POST /bootstrap` runs `/home/<char>/bootstrap.sh` inside the sandbox when present.
- **Systemd compatible**: Automatically clears inherited `AmbientCapabilities` (e.g. `CAP_NET_BIND_SERVICE`) via `setpriv` before launching `bwrap`.

## Requirements
- Linux host with `bubblewrap` installed (`sudo apt install bubblewrap`).
- `enableServerPlugins: true` in SillyTavern's `config.yaml`.
- In unprivileged LXC containers (e.g. Proxmox), enable `nesting=1`.

## Installation
From your SillyTavern root directory:
```bash
node plugins.js install https://github.com/ZhenyaPav/SillyTavern-Plugin-LocalShell
```
Enable server plugins in `config.yaml` and restart SillyTavern:
```yaml
enableServerPlugins: true
```

## Configuration
`config.json` is auto-created in the plugin directory on first startup (see `config.example.json`) and reloaded on each request:
```json
{
  "homesRoot": "data/default-user/shell-homes",
  "allowNetwork": true,
  "defaultTimeoutMs": 30000,
  "maxTimeoutMs": 120000,
  "maxOutputBytes": 262144,
  "roMounts": [
    { "host": "/path/on/host", "guest": "/data" }
  ],
  "rwMounts": []
}
```
Mount policies live strictly on the server and are never accepted from client requests.

## Endpoints (`/api/plugins/local-shell`)
- `GET /status` — `bwrap` availability/version and active mount/timeout config.
- `GET /skills?char=<name>` — frontmatter list of global + character skills.
- `POST /bootstrap` — runs `/home/<char>/bootstrap.sh` if present.
- `POST /exec` — executes `{ command, char, group, groupMode, cwd, timeoutMs }` inside `bwrap`.

## Tests
```bash
node --test index.mjs test.mjs
```
(Or simply `node --test test.mjs` from the plugin directory.)
