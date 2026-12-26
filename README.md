# Central Hub

Central Hub is a standalone desktop information client for searching, reading sources, checking, synthesizing, and explaining information through a model you configure. It includes English and Vietnamese interfaces, conversation history, execution traces, and local usage accounting.

It works independently of Revamp and ChatGPT Project files. One suitable provider is enough; API use does not require Codex CLI or Claude CLI.

```text
UI → application-owned information core → provider / SEARCH / READ adapters
   → Tauri native boundary → network / credentials / filesystem / CLI
```

The model proposes the next step; application code validates execution contracts, references, budgets, and cancellation. Web content is untrusted input. Contract validation does not establish that a source supports a conclusion or that an answer is correct. Current and legacy traces are distinguished when reading history.

## Platform and prerequisites

The current supported platform is **Windows**. A specific minimum Windows version has not been established, and compatibility across all Windows 10/11 versions has not been verified. macOS and Linux are unverified and unsupported. Native credential and process handling currently target Windows first.

Install:

- Node.js and pnpm. The locked Vitest version requires Node `^20.0.0 || ^22.0.0 || >=24.0.0`. Verification used Node `26.7.0` and pnpm `11.3.0`; these are tested versions, not separate application minimums.
- Rust with the MSVC toolchain. Verification used Rust/Cargo `1.100.0`; the manifest does not declare a minimum `rust-version`.
- Microsoft C++ Build Tools with **Desktop development with C++**, Windows SDK, and WebView2 Runtime, as described in the [Tauri 2 Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows).

## Install, test, and run

Run these commands from the directory containing `package.json` and `src-tauri/`:

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml
pnpm tauri dev
```

`pnpm build` checks TypeScript and builds the frontend into `dist/`. Use `pnpm tauri dev` for the desktop application with native IPC; `pnpm dev` runs only Vite. Rust tests skip `#[ignore]` tests by default. With dependencies already cached, run Rust tests without downloading dependencies:

```powershell
cargo test --offline --locked --manifest-path src-tauri/Cargo.toml
```

To build a local release executable:

```powershell
pnpm desktop:release
```

This runs `tauri build --no-bundle`. The default output is `src-tauri/target/release/central-hub-app.exe`, unless the Cargo target directory is overridden. With `bundle.active = false`, the build does not create an installer, signing, or an updater.

By default, `pnpm test` uses fixtures, mocks, and loopback servers without contacting real providers, provided the opt-in variables in the [testing guide](docs/testing.md) are unset. Do not use `--ignored` for offline verification. Installing dependencies may require Internet access; offline testing here means testing without real provider services.

## Provider setup

Open Settings, select or create a provider profile, set its model, select the Main profile, and save. Install only the dependencies needed for your chosen provider.

| Provider | Requirements and credentials | Missing prerequisites |
| --- | --- | --- |
| OpenAI-compatible API | An endpoint and model supporting Chat Completions or Responses according to `apiMode`. Enter a key in Settings if required; the application stores it in Windows Credential Manager. A loopback server such as Ollama may work without a key, but needs a running server and suitable model. | Incorrect endpoint/model/key settings or an unavailable server cause request errors. The application does not install servers or models. |
| Codex CLI (`cli-codex`) | Install `codex` in PATH and sign in through the CLI. The bridge uses `app-server`. CLI authentication is independent of the application credential store. | A missing executable is reported. Missing authentication or an incompatible CLI may cause invocation failures. |
| Claude CLI (`cli-claude`) | Install `claude` in PATH and sign in separately. The adapter uses `-p`/`stream-json`. CLI authentication is independent of the application credential store. | A missing executable is reported. Authentication or CLI mode errors are returned by the process. |

CLI tools are restricted during invocation; the application owns SEARCH/READ. CLI → API fallback applies only to eligible quota/rate-limit failures when enabled with an API profile selected. Missing executables and user cancellation do not trigger fallback. After a fallback, the rest of that turn stays on the API profile. Fallback may send data to another provider and incur charges. A rate-limited API request (HTTP 429) is repeated at most twice, waiting up to 30 seconds each time; an exhausted quota is not retried.

[config.example.json](config.example.json) is a reference for profiles/settings; the application does not automatically load it from the source directory. Its Main profile is `openai-default`, matching the runtime default. Configure an appropriate key/model before sending requests. CLI and Ollama profiles are optional alternatives. Configure through Settings; runtime settings are saved in app-data as `settings.json`. A `secretRef` is a reference ID, never an API key. Remote endpoints require HTTPS; HTTP is limited to loopback. Use trusted endpoints. Protocol compatibility and JSON flags must match the model; compatibility with every API described as OpenAI-compatible is not guaranteed.

## SEARCH and READ

- **SEARCH** uses Brave Search. Save a Brave API key in Settings to use it. Queries may be generated from conversation content and are sent to Brave. A missing key is reported as an unavailable tool.
- **READ** fetches URLs directly through Rust HTTP without Brave credentials. URL/DNS guards block private and prohibited addresses, pin validated addresses, revalidate redirects, and allow at most five redirects. Content is capped at **2 MiB**; excess content is cut off and marked `truncated`. The default timeout is 12 seconds. These limits apply to READ, rather than all provider responses.

These guards reduce risk without guaranteeing absolute safety. Fetching a URL does not establish that its content is trustworthy or a conclusion is correct.

## Data, credentials, and trust boundaries

| Destination | Data it may receive or store |
| --- | --- |
| Selected provider or fallback API | User messages, selected history/context, Application Context, task/protocol state, selected specialist guidance, and web evidence. |
| Brave | SEARCH queries, potentially derived from conversations. |
| READ URL hosts and accepted redirects | HTTP requests including URL paths/queries and connection information. |
| Local CLI and its services | Input passed through the CLI process; authentication and service processing belong to that CLI. |
| Local app-data | Settings, sessions and traces, `usage.json`, and backup/recovery/quarantine files when needed. If stored entries are unusable, the original history is kept as `sessions.skipped.<id>.json`. |
| Windows Credential Manager | Application-managed provider/Brave API keys associated with `secretRef`; Rust retrieves them for requests. |

The default app-data directory is `%APPDATA%\com.centralhub.app\`. `CENTRAL_HUB_APPDATA_DIR` overrides it for the application process. Starting the application again focuses the open window, because two processes would overwrite each other's history; a process with an overridden directory is exempt. Conversations, traces, and usage are local files, not an encrypted secret store. Deleting a conversation does not delete the usage ledger. The frontend/WebView and native IPC are trusted application components. Do not run a modified frontend or treat IPC as a sandbox for untrusted code. The native boundary has network, credential, filesystem, and local CLI execution privileges.

Application-managed keys are separated from settings. **Secrets you paste into chat may still be stored or sent to a provider.** Sessions, traces, and JSON exports can contain sensitive text, model output, and source content. Live reports/logs can include requests, outputs, traces, and profile information. Review and redact data before sharing; do not commit credentials, app-data, real exports, or live reports. See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Additional testing and limitations

The [testing guide](docs/testing.md) describes opt-in variables, costs, and access to real data. [CONTRIBUTING.md](CONTRIBUTING.md) describes contribution and regression expectations.

Usage is a local observation, not a provider bill or quota; missing data is marked. Budgets and timers cannot guarantee that a service stops billing after submission. English is the canonical language for public documentation and the default product surface. The Vietnamese interface remains available. User content, source text, stored history, and external provider diagnostics retain their original language. Compatibility with every provider and desktop behavior on every Windows version have not been verified.

The Windows workflow in `.github/workflows/ci.yml` expects this source package at a repository root. GitHub does not automatically run a workflow nested within the parent repository. It tests and builds without real providers and does not publish binaries. `.github/workflows/windows-exe.yml` builds the unsigned Windows executable for version tags or on request and keeps it as a workflow artifact.

## License and icon

Copyright (c) 2026 lead21pc. Current development and future releases are distributed under the [Mozilla Public License 2.0 (MPL-2.0)](LICENSE). This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Central Hub v1.0.0 was released under the [MIT License](https://github.com/lead21pc/central-hub/blob/v1.0.0/LICENSE); that MIT grant remains applicable to that release. The license change applies to subsequent development and future releases.

The previous icon has been replaced with an original, project-owned asset created specifically for Central Hub and distributed under the current project license. Its canonical source is [src-tauri/icons/source.svg](src-tauri/icons/source.svg). The PNG/ICO assets are generated from that source; no third-party logo or icon asset is used. See [the provenance record](src-tauri/icons/PROVENANCE.md) for authorship, licensing, and regeneration details.
