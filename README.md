# Central Hub

[![Offline qualification](https://github.com/lead21pc/central-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lead21pc/central-hub/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/lead21pc/central-hub)](https://github.com/lead21pc/central-hub/releases/latest)
[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

**A Windows desktop app that searches the web, reads the sources, and answers with citations, using the AI model you choose.**

Bring an API key, a local Ollama model, or your existing Codex CLI or Claude CLI sign-in. Conversations, traces, and usage records are stored as files on your computer. The app has no account of its own.

> [!NOTE]
> Windows only. The executable is not code-signed, and there is no installer or automatic updater.

## What it does

- **Researches before answering.** The model can ask for a Brave web search or for a page to be read, then judges whether the evidence is enough before it responds.
- **Checks citations in code.** A linked citation is accepted only if the app actually read that page during the turn. Plain URLs that were not read are flagged in the trace.
- **Shows its work.** Each answer has a trace of its tasks, searches, pages read, sources, and warnings.
- **Works with your provider.** Presets for OpenAI, OpenRouter, Gemini, Kimi, and Ollama, any compatible endpoint, Codex CLI, and Claude CLI.
- **Can switch at a limit.** If a CLI reaches its quota, the turn can continue on an API profile you selected.
- **Keeps history usable.** Import and export JSON backups, export a conversation as Markdown, and review local token usage.
- **Speaks English and Vietnamese.**

A checked citation shows that the page was read. It does not prove that the page supports the claim or that the answer is correct.

## Download

1. Download `central-hub-v<version>-windows-x64.zip` from the [latest release](https://github.com/lead21pc/central-hub/releases/latest) and extract it.
2. Run `central-hub-app.exe`. Windows SmartScreen may warn because the file is unsigned.

The app needs the [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/), which most current Windows installations already include. You can also [build from source](#build-from-source).

## First run

1. Open **Settings** and add a provider preset, or create your own profile.
2. Set the model. Enter an API key if the provider needs one.
3. Select it as the **Main** profile and save.
4. Optional: add a Brave Search API key to enable web search. Reading pages by URL works without it.

To have the app write a reusable prompt instead of an answer, put `/AT` alone on the first line. `/AT P1` drafts a prompt from the whole conversation, and `/AT P2` revises a prompt you supply.

## Provider setup

One suitable provider is enough. API use does not require Codex CLI or Claude CLI.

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

## How it works

```text
UI → application-owned information core → provider / SEARCH / READ adapters
   → Tauri native boundary → network / credentials / filesystem / CLI
```

The model proposes the next step. Application code validates the proposal, runs the search or read, and enforces references, budgets, and cancellation. Web content is treated as untrusted input. The interface is React and TypeScript; the native side is Rust with Tauri 2.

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

## Limitations

- Compatibility with every provider, every model, and every Windows 10/11 version has not been verified.
- Usage is a local observation, not a provider bill or quota; missing data is marked.
- Budgets and timers cannot guarantee that a service stops billing after submission.
- English is the canonical language for documentation and the default interface. User content, source text, stored history, and provider diagnostics keep their original language.

## Build from source

### Platform and prerequisites

The current supported platform is **Windows**. A specific minimum Windows version has not been established, and compatibility across all Windows 10/11 versions has not been verified. macOS and Linux are unverified and unsupported. Native credential and process handling currently target Windows first.

Install:

- Node.js and pnpm. The locked Vitest version requires Node `^20.0.0 || ^22.0.0 || >=24.0.0`. Verification used Node `26.7.0` and pnpm `11.3.0`; these are tested versions, not separate application minimums.
- Rust with the MSVC toolchain. Verification used Rust/Cargo `1.100.0`; the manifest does not declare a minimum `rust-version`.
- Microsoft C++ Build Tools with **Desktop development with C++**, Windows SDK, and WebView2 Runtime, as described in the [Tauri 2 Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows).

### Install, test, and run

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

On GitHub, `ci.yml` tests and builds on Windows without real providers. `windows-exe.yml` builds the unsigned executable for version tags or on request and keeps it as a workflow artifact. Neither publishes a release.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution and regression expectations, the [testing guide](docs/testing.md) for opt-in tests that use real services, and [SECURITY.md](SECURITY.md) before reporting a vulnerability.

## License

Copyright (c) 2026 lead21pc. Distributed under the [Mozilla Public License 2.0](LICENSE). This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Version 1.0.0 was released under the [MIT License](https://github.com/lead21pc/central-hub/blob/v1.0.0/LICENSE), and that grant still applies to that release. The icon is an original project asset; see its [provenance record](src-tauri/icons/PROVENANCE.md).
