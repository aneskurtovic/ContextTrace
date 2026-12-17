# ContextTrace

ContextTrace reads local Codex CLI and Claude Code session logs. Use it to
inspect a conversation, see which items filled a turn's context window, and
trace changes across turns. The desktop app and the `ct` CLI distinguish
recorded usage from reconstructed context and estimates.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![ContextTrace overview showing prompt growth and context composition for a synthetic session](docs/images/desktop-overview-dark.png)

[Light theme screenshot](docs/images/desktop-overview-light.png)

## Install

Windows x64 is the supported release platform. Download the per-user installer,
portable desktop ZIP or CLI ZIP from the [latest stable release](https://github.com/aneskurtovic/ContextTrace/releases/latest).
The portable desktop requires Microsoft Edge WebView2 Runtime. Extract the CLI
ZIP and put `ct.exe` on your PATH.

To download the stable installer, verify its published SHA-256 checksum and
run setup from PowerShell:

```powershell
irm https://raw.githubusercontent.com/aneskurtovic/ContextTrace/main/scripts/install.ps1 | iex
```

The installed desktop checks for stable updates after startup. Accept an offer
in the app to verify the updater signature and launch the installer, then
reopen ContextTrace. You can also run a newer installer over the existing
installation. Windows may show SmartScreen for installers without Authenticode
signing. Uninstalling preserves the session archive. See the
[archive and export guide](docs/guide.md#archiving-and-exporting-sessions).

## Quickstart

In the desktop app, open a session and select **Conversation** to read the
recorded blocks. Use **Overview** for prompt growth, **Context** for contributors
to the selected turn, and the **Spend dashboard** for recorded cache usage and API
list-price estimates.

```powershell
ct roots
ct sessions --limit 10
ct context <session-id>
ct largest <session-id> --category tool-outputs --min-tokens 2000
```

See the [user guide](docs/guide.md) for desktop workflows and CLI examples, the
[methodology](docs/methodology.md) for measurement limits, and the
[compatibility policy](docs/FORMAT-COMPATIBILITY.md) for tested input formats.

## Commands

Run `ct <command> --help` for flags and accepted arguments.

| Task | Commands |
|---|---|
| Find sessions and recorded subagent families | `roots`, `sessions`, `families`, `stats` |
| Read the recorded conversation or inspect parsed events | `transcript`, `inspect` |
| Measure and compare context | `context`, `largest`, `growth`, `residual`, `diff`, `ghost`, `trace`, `compactions` |
| Estimate API spend and forecast usage costs | `cost` |
| Inspect instruction signatures or compare recorded files with disk | `instructions`, `instruction-files` |
| Check parse fidelity and find credential-shaped values | `doctor`, `fidelity`, `secrets` |
| Save a session or export typed records | `archive`, `export` |
| Read an explicitly selected saved stdout or app-server capture | [`import`](docs/STREAM-IMPORTS.md) |
| List, resolve and lint Claude Code and Codex configuration files | `config ls`, `config resolve`, `config lint` |
| Serve read-only session queries over local stdio JSON-RPC | `mcp` |

## Privacy

ContextTrace reads agent logs locally and never writes them. Session content
stays on the machine. The desktop **Config** view writes an agent configuration
file only when you save it, after a check and a diff of the change; the
previous version is kept as a snapshot under the archive root so the change can
be undone. The CLI and MCP server only read configuration. Update and price lookups fetch public data from GitHub.
When you choose **Resume**, the installed agent CLI uses its own permissions,
network access and session storage. Archives and exports can contain sensitive
material. Use the [redaction options](docs/guide.md#archiving-and-exporting-sessions)
and inspect files before sharing.

## Build from source

Use Rust stable (workspace minimum 1.88). Windows builds require the MSVC
toolchain and Visual Studio's **Desktop development with C++** workload. For
desktop development, install Node.js 22.13 or newer.

```powershell
cargo build --release --locked -p ct-cli
cd crates/ct-ui
npm ci
npm run tauri dev
```

On Windows the CLI is built at `target\release\ct.exe` relative to the repository
root. Run `npm run dev` in `crates/ct-ui` for a browser preview with synthetic
sessions. See [Linux](docs/LINUX.md) and [macOS](docs/MACOS.md) for platform
development builds and acceptance status.

## Documentation and contributing

Start at the [documentation index](docs/README.md). Contributors should read
the [repository guidance](CLAUDE.md) and [Woodpecker CI checks](docs/CI.md).
Maintainers publish through the [release procedure](docs/RELEASING.md).

## License

[MIT](LICENSE)
