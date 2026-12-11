# Contributing

Development currently targets Windows; macOS/Linux have not been verified. Install Node.js, pnpm, Rust MSVC, C++ Build Tools/Windows SDK, and WebView2 as described in the [README](README.md#platform-and-prerequisites).

From the application directory:

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml
git diff --check
```

Add `--offline` to Cargo when dependencies are cached. `pnpm tauri dev` runs the development desktop application; `pnpm desktop:release` builds an executable without bundling.

Keep changes focused on a concrete problem. For code changes, add or run regression checks for affected behavior and describe the verification, results, and remaining gaps. A successful build does not replace behavioral verification. Provide desktop verification steps for UI/native changes that cannot be automated.

English is canonical for public documentation, the default UI, application-owned runtime diagnostics, and examples of the English product surface. Preserve intentional Vietnamese localization, multilingual test coverage, exact historical compatibility data, and user/source content. Check both English rendering and representative Vietnamese translations when changing locale mappings.

Default tests do not call real providers when opt-in variables are unset. Do not run ignored Rust tests or enable live tests by default. Opt in only as described in [docs/testing.md](docs/testing.md), after reviewing credentials, costs, and data access/transmission. Do not use real accounts in CI.

Do not commit credentials, `.env` files, app-data, real session transcripts/exports, backup/recovery data, or live reports/logs. Review new files and diffs before submitting. Fixtures must use clearly identifiable synthetic data. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

Unless explicitly stated otherwise, contributions are submitted under the repository's current license, MPL-2.0.
