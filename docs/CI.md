# Continuous integration

The [Woodpecker workflows](../.woodpecker/) run these checks on pushes to
`main`:

| Workflow | Checks |
|---|---|
| `frontend` | React tests and production frontend build on Linux. |
| `rust` | Portable formatting, lint, tests and Rust 1.88 minimum-version check. |
| `windows` | Full workspace lint and tests, native Tauri/MSVC build, release tooling tests and Windows CLI smokes. |
| `linux-desktop` | Native desktop bundles and headless WebKitWebDriver startup/IPC smoke. See [Linux build instructions](LINUX.md). |

The [opt-in macOS workflow](MACOS.md#build-on-a-mac) needs a trusted native
agent. Check pipeline results for the exact pushed commit. Version-tag checks
and clean-host acceptance are in the [release procedure](RELEASING.md).

## Local checks

Portable checks intended for Linux and Windows:

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --exclude ct-ui --all-targets --locked -- -D warnings
cargo test --workspace --exclude ct-ui --all-targets --locked
cargo +1.88.0 check --workspace --exclude ct-ui --all-targets --locked
npm ci --prefix crates/ct-ui
npm test --prefix crates/ct-ui
npm run build --prefix crates/ct-ui
```

For Windows-specific changes, run the relevant full-workspace, fixture,
release tooling or smoke checks:

```powershell
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --all-targets --locked
cargo build --release --locked -p ct-cli
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/check-fixture-manifest.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/test-fixture-manifest.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/smoke-cli.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/smoke-secrets.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ci/smoke-archive.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/test-release-notes.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release/test-asset-names.ps1
node --test scripts/release/release-assets.test.cjs
```

Run the native desktop build on Windows with MSVC and WebView2 prerequisites:

```powershell
Push-Location crates/ct-ui
try {
    npm ci
    .\node_modules\.bin\tauri.cmd build --no-bundle --ci -- --locked
} finally {
    Pop-Location
}
```

The unbundled Windows build checks native compilation. Resume regressions use
stub CLIs. The fixture catalog defines tested session shapes. Real-agent
restoration, published artifacts and installed-app behavior each have their
own acceptance checks.
