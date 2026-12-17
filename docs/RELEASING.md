# Windows release procedure

The trusted Woodpecker Windows agent packages, publishes and verifies every
version tag. The standard Windows x64 release has six assets.

- `ContextTrace-<version>-windows-x64-setup.exe` — per-user NSIS installer
- `ContextTrace-<version>-windows-x64-setup.exe.sig` — updater signature
- `latest.json` — updater feed metadata
- `ContextTrace-<version>-windows-x64-portable.zip` — desktop executable,
  license and portable-use notes
- `ContextTrace-<version>-windows-x64-cli.zip` — `ct.exe` and license
- `SHA256SUMS.txt` — checksums for the downloadable files

The tag pipeline's Linux gate waits for successful `windows`, `rust` and
`frontend` Woodpecker **push** statuses on the exact tagged commit. The Windows
push check runs on `main`, and the tag reuses those three checks. The Linux
gate has no release credentials and waits up to an hour for pending checks.
A failed required check stops the release. The Windows workflow signs and stages the files,
creates a public prerelease, uploads the files, checks all uploaded digests,
and promotes the release to stable. The updater reads the
stable `releases/latest/download/latest.json` feed, so the prerelease remains
outside its update channel until all assets are verified. `latest.json` is
uploaded last, and the final promotion explicitly sets and verifies GitHub's
latest stable release pointer. Retry failures through Woodpecker for the same
tag. The publisher reuses assets with matching digests, uploads missing ones
and stops on mismatches.

## Before tagging

1. Confirm all source checks pass and the release version is consistent in
   `Cargo.toml`, `crates/ct-ui/package.json` and
   `crates/ct-ui/src-tauri/tauri.conf.json` (plus their lockfiles).
   Add user-facing notes in `docs/releases/v<version>.md`; the Woodpecker
   publisher uses that file as the release description when present.
2. Run the [fixture manifest and validator regression checks](CI.md#local-checks).
3. Configure the two Woodpecker secrets for the `tag` event only.
   - `TAURI_SIGNING_PRIVATE_KEY` goes to packaging. Keep it stable because
     installed apps trust its embedded public key. The workflow supplies an
     empty password for the current unencrypted key. The packaging script
     removes it from the build process environment, restores it for bundling,
     then clears it.
   - `GITHUB_RELEASE_TOKEN` goes to publishing. Use a fine-grained token
     scoped to this repository with **Contents** write permission.
4. Restrict release tags to trusted maintainers and keep untrusted
   pull-request code off the Windows release runner.
5. Push the exact commit to `main` and confirm its Woodpecker push checks are
   present. Create and push the version tag for that commit.

## Verify the published release

Record the result from the Windows tag pipeline. It verifies staged updater
signatures and the feed's version-pinned asset URLs, compares GitHub's asset
digests with the staged SHA-256 values, and checks that the release is
stable and latest. The public updater feed is
`https://github.com/aneskurtovic/ContextTrace/releases/latest/download/latest.json`.

## Clean-host acceptance

Record these results separately after publication. Use a separate clean
Windows host for the installed and portable checks.

1. install without administrator elevation and launch from the Start menu;
2. confirm discovery and inspection for both supported agent log formats;
3. run the newer installer over the previous version and verify the app still
   launches;
4. uninstall and confirm app files/shortcuts are removed while
   `%LOCALAPPDATA%\ContextTrace-archive` remains;
5. run the portable desktop app and CLI archive, noting that the desktop
   requires Microsoft Edge WebView2 Runtime;
6. verify the signed updater offer and user-confirmed update flow, then record
   any crash, stale-data or format-drift evidence.
7. create a new notification and click its Windows toast with the app open on
   another tab, minimized, and closed; confirm that it restores or launches the
   app and highlights the linked Conversation record. Test the notification
   menu from every tab, a turn-only finding, and an expired notification. Old
   toasts do not gain activation when the application is upgraded.
8. open a local image from Context composition, reveal it in Explorer, and copy
   its full path. Repeat with a long path and spaces, a deleted temporary file,
   and a non-file tool label; record actual Windows file-association behavior.
9. resume an existing Codex and Claude conversation from the installed app,
   confirm the displayed ID is restored, and check a missing temporary folder
   with a replacement directory plus subagent parent routing. Confirm visible
   terminal behavior and report CLI versions; stub tests do not close this gate.

Tauri updater verification and Windows Authenticode are separate checks.
Report each explicitly. An installer without Authenticode can trigger
SmartScreen even when the Tauri updater signature verifies.

## Optional macOS release inputs

Windows-only remains the default. The optional macOS path has not yet been
exercised on native Macs or in a release pipeline; do not enable it until the
infrastructure, signing and acceptance gates below are met. Follow the native
preparation procedure in [macOS port notes](MACOS.md) for each architecture at
the exact commit and version intended for the tag. The updater key remains on
the Windows runner, where final tag packaging signs the updater archives.

Provision a trusted, access-controlled transfer to the Windows agent. Its
intake root must contain exactly `arm64` and `x64` directories, each with its
native `evidence.json`, DMG, CLI archive and updater app archive. Evidence
records the commit, tag, architecture and SHA-256 for those files. A hash
delivered alongside an artifact does not authenticate its origin; the transfer
and native host must themselves be trusted. Configure both Woodpecker Windows
packaging and publishing steps with `CONTEXTTRACE_MACOS_RELEASE=1` and the same
absolute `CONTEXTTRACE_MACOS_INTAKE_DIR`. The live workflow does not provision
these settings or a Mac runner. Missing or mismatched inputs fail the opt-in
path. Retrying a tag requires the same mode and matching inputs.

The Windows pipeline assembles the artifacts, signs and verifies the updater
archives, checks staged checksums and version-pinned feed entries for
`darwin-aarch64` and `darwin-x86_64`, publishes, and verifies uploaded asset
digests. See the [Tauri updater format](https://v2.tauri.app/plugin/updater/).
Native build evidence and separate clean-host installation, Gatekeeper and
updater acceptance on both architectures remain distinct from Woodpecker
results. Development handoffs are not release inputs.

## Optional Linux release inputs

Windows-only remains the default. Linux x86_64 release intake is opt-in and has
not yet been exercised in a tag pipeline. On a trusted Debian 12 x86_64 host,
install the prerequisites in `.woodpecker/linux-desktop.yaml` and run
`bash scripts/release/prepare-linux.sh v<version> <commit> <new-absolute-output-directory>`
from a clean checkout at the exact release commit. The output contains a deb,
an AppImage, a CLI archive and `evidence.json` with their hashes. The deb has
no built-in updater; the AppImage is built with the `linux-updater` feature.
The updater signing key must remain on Windows. A checksum transferred alongside
an artifact does not authenticate its origin: the host and transfer must be
trusted. Configure both Windows packaging and publishing steps with
`CONTEXTTRACE_LINUX_RELEASE=1` and the same absolute
`CONTEXTTRACE_LINUX_INTAKE_DIR`; no host, transfer, or settings are provisioned
by this repository. Retries require the same mode and matching inputs.

The Windows tag pipeline first requires the `linux-desktop` push status to pass
on the exact tagged commit, then validates the intake, signs the AppImage, generates a
`linux-x86_64` feed entry, and checks staged and published digests. This does not
prove Linux installation or updater behavior. Separately test the deb and
AppImage on clean supported Linux desktops, including protocol registration,
notifications, archive preservation, launch, upgrade and uninstall. Record
these results independently from Woodpecker CI and Windows acceptance.
