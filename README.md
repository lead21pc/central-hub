# Authority Integrity Search (AIS)

[![Offline qualification](https://github.com/lead21pc/Authority-Integrity-Search/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lead21pc/Authority-Integrity-Search/actions/workflows/ci.yml)
[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue)](LICENSE)

**A Windows desktop app for honest search: every verdict is tied to a verbatim quote from a page that was actually read, and every paid step waits for your approval.**

AIS was called Central Hub until version 1.1.0. Versions restart at **0.1.0** under the new name; see [History](#history) for how it got here and why the architecture changed.

> [!NOTE]
> 0.4.0 is milestone M4 of the rebuild: AT and the package rules. **Làm rõ yêu cầu** has a small model (`gpt-6-luna`, no reasoning effort) turn what you typed into a TaskSpec draft that you approve or dismiss: the niche, the statements to check, the conditions with HARD or SOFT, and the fields the package still needs. Code, not the model, applies the rules: an allergy is always HARD and is checked by its words, a price limit is a number and a currency. In Shopping and Food the loop lists offers with checked quotes, and code greys out an offer that breaks a HARD condition, keeping it with the reason. It builds on M3 (0.3.x), the new AIS loop, which searches with Brave (after a separate confirmation for the paid call), reads each page once in full (PDF included, with a browser-header retry and the Wayback Machine copy when a site refuses), sends each page to the model once, keeps only findings whose quote is found in the stored page, computes verdicts in code, looks for counterevidence and an independent source, and stores cases and pages in SQLite. Steps from M5 on are visible but not plugged in yet, and say so. The previous pipeline still works in the **Hỏi đáp (pipeline cũ)** tab and as the **Hỏi nhanh** step. Windows only; the executable is not code-signed.

## Why it exists

Many tools that call themselves search fail in four ways. AIS is built so that each of them is caught by code, not by trusting the model:

1. **Claiming to have read a page after seeing only its title, snippet, or a cached copy.** A read record stores the read level (`snippet`, `partial`, `full`) and the share of the page that was read. A snippet can never support a verdict.
2. **Mixing facts from different sources.** Each quote belongs to one read record of one source. Copies of the same origin count as one source.
3. **Citing sources that do not exist.** A quote can only be created from a read record, and a verdict of TRUE or FALSE needs at least one quote.
4. **Reading half a page and calling it read.** A truncated page is `partial` with its percentage, never `full`.

Not found is shown as INSUFFICIENT, never as FALSE.

## The workbench

- **Cases, one niche each:** VERIFY (claims), RESEARCH (sub-questions and coverage), Shopping (offers against HARD and SOFT conditions), Food (places and dishes against conditions, such as an allergy), and identification of films and music you only vaguely remember (candidates × remembered clues).
- **A table per niche.** Each niche is a module that declares its own columns. The workbench draws whatever the module declares.
- **Details pane.** Shows the quote, its source, the read level, and the steps that can start from the selected row.
- **Step queue.** Every action is a named step with an estimated price. A step runs only after you approve it. A turn is capped at **$1**; a step that would go over the cap, or whose price is unknown, is blocked.
- **Sources and quotes.** Paste a URL to add a source. **Đọc trọn trang** reads it once, stores the text by sha-256 and records `full` (100%) or `partial` (with its share). Paste a quote from that page and **Kiểm đoạn trích** checks, in code, that it is in the stored text word for word (whitespace, Unicode forms, and typographic quotes and dashes are normalised; nothing else). A quote that is not found can never support a verdict.
- **AIS loop.** **Đề xuất bước tiếp theo** proposes the next step in the order search, read, extract findings, counterevidence, independent source, within the depth (6, 12 or 24 page reads). Search results are leads with a snippet, never evidence. **Trích finding kèm trích dẫn** sends each stored page to the model once, in parts of 24,000 characters; a finding is kept only when its verbatim quote is in that page, and the case records how many parts the model saw. Copies of one article on different sites are grouped and count as one source. Verdicts come from quotes in code: both sides quoted is CONFLICTED, read but nothing quoted is INSUFFICIENT.
- **AT and package rules.** **Làm rõ yêu cầu** drafts a TaskSpec from what you typed, with the fields still missing and the questions that fill them; nothing changes until you approve it, and a case that already has evidence keeps its niche. The rules for Technical, Shopping and Food are JSON files in `src/niches/rules`: required fields, condition kinds with their default strength and check, allergen words, priority order, and sales channels. An allergy is matched by whole words in the item name and the page read; a page that does not mention it leaves the condition unknown, never safe. **Kiểm điều kiện HARD** runs in code with 0 tokens, and **Phủ thêm kênh bán** searches the package's channels with one `site:` query each.
- **Model for the loop.** Pick an API profile and a model with a price on file (default `gpt-6.1-terra`, no reasoning effort). The fixed rules go first so the provider's prompt cache can reuse them; cache writes and reads are priced separately.
- **Page search.** Every page read is kept in a local SQLite full-text index; search it and add a hit as a source without fetching it again.
- **Real cost.** Each finished step shows the measured cost next to the estimate, from the token usage the provider reports. Workbench usage is added to the usage ledger of the chat tab.
- **Đo baseline tab.** Runs ten fixed cases through the old pipeline on an API profile you pick whose model has a price on file (the key stays in Windows Credential Manager; CLI profiles are not offered, since they use the subscription quota and the cap cannot apply), stops each case at the $1 cap, and produces a Markdown and JSON report: time, cost, reads, and the four failures counted by code from the trace. The report contains the answers: review it before sharing.
- **VI | EN switch** at the top right of the window changes the whole interface at once.
- **Slots.** 16 places reserved for later milestones. An empty slot reads "Chưa cắm, Mx" (not plugged in yet, arrives in milestone Mx) instead of pretending to work.

## History

AIS is the third form of one idea: a search assistant that only states what it has actually read.

| When | What | What it taught |
| --- | --- | --- |
| June to September 2026 | `lead21pc/ai-search`, a Python and Streamlit search assistant. This is where AIS (Authority Integrity Search) started. | Pages were cut to 5,000 characters, and answers built from search snippets or from facts mixed across sources were accepted. |
| October 2026 | **Central Hub** as a prompt system for ChatGPT, in [ChatGPT-Creative-Workshops](https://github.com/lead21pc/ChatGPT-Creative-Workshops/tree/main/Central%20Hub) (first commit `7ae3e94`, 2026-10-17): custom instructions, a 9-stage Router, a 10-stage AIS protocol, and domain packages. The name came from ChatGPT's feature set of that time (one hub that routes to packages), not from a plan to support many model providers. | Every rule lived in the prompt. Whether a page was read in full, or a quote was real, still depended on the model reporting it honestly. |
| December 2026 | The Central Hub desktop app (Tauri, React, Rust). It began inside the same workshop repository on 2026-12-01; on 2026-12-06 (`8869ddf`) the Hub runtime was replaced by a standalone information core, and this repository started at v1.0.0 on 2026-12-11. v1.1.0 followed on 2026-12-26. | The app could fetch and read pages itself, but it kept the prompt-era pipeline. |
| January 2027 | A review of v1.1.0 (2027-01-01), then the rebuild as **Authority Integrity Search**, with versions restarting at 0.1.0. | See below. |

**Why the architecture changed this much.** The review found two kinds of problems that the old pipeline could not fix by tuning.

- **Cost.** Every step resent all the pages read so far, so input grew with the square of the number of steps: twelve reads of 40,000 characters came to about 424,000 input tokens for one question. Changing state sat in front of the history, which defeated the provider's prompt cache. The final answer was not streamed, and the full text of every page was saved with each session, so the session file grew by about half a megabyte per research turn.
- **Trust.** The four failures in [Why it exists](#why-it-exists) (reads claimed from snippets, facts mixed across sources, invented sources, half-read pages) were rules the model was asked to follow, and the code accepted its word. A prompt cannot enforce them.

So the rebuild moved the rules out of the prompt and into code, and made the search the core rather than one package among many:

- A page is read by the app and stored by its hash. The case records how much of it was read, and the model gets each page only once.
- A finding counts only if its verbatim quote is found in that stored page, and verdicts are computed from quotes in code.
- Each action is a named step with a price that you approve, under a $1 cap per turn, instead of one long hidden pipeline.
- One workbench shows a view per niche (verify, research, shopping, food, identifying a half-remembered film or song) in place of the chat-only interface, because narrowing down from one remembered fragment needs evidence you can see and steer.

From the old concept, AIS keeps the AIS protocol's intent, the request-clarifying funnel (AT, milestone M4), and the domain packages as niches. It drops what does not serve honest search: the worldbuilding packages and the old image-generator architecture. The old pipeline stays available in the **Hỏi đáp (pipeline cũ)** tab for comparison.

## Roadmap

| Milestone | Brings |
| --- | --- |
| M1 (0.1.0) | Workbench, core data types, plug-in contracts, step queue with the $1 cap, sample cases, old pipeline as one step |
| M2 (0.2.0) | Live cost measurement, read ledger with coverage, quote verification in code, baseline of the old pipeline |
| M3 (0.3.0, 0.3.1) | New AIS loop (each page read once, only verified findings carried forward), Brave search, counterevidence, SQLite store |
| M4 (0.4.0) | AT: clarifying a weak request into a task spec you approve; package rules for Technical, Shopping, and Food |
| M5 | Clue ledger and narrowing questions for identification; TMDB, Wikidata, Wayback Machine, MusicBrainz |
| M6 | Search by image, including an image generated from your description |
| M7 | Search by sound: fingerprint, humming, beat and tempo, lyric transcription |

People-search OSINT (emails, usernames, IP addresses, faces) is out of scope.

## Third-party services and their terms

The code is under MPL-2.0. Each service below has its own terms, which bind whoever uses the key or the data, not the code license. AIS uses your own keys.

| Service | Used for | Terms to know | In 0.4.0 |
| --- | --- | --- | --- |
| OpenAI API (or another provider you configure) | Model steps | Paid per token by your account | Yes: AT, loop steps and the old pipeline |
| [Brave Search API](https://api-dashboard.search.brave.com/documentation/pricing) | Web search | Paid per request | Yes: search and sales-channel steps, each confirmed separately, and the old pipeline |
| [TMDB](https://developer.themoviedb.org/docs/faq) | Film candidates and attributes | Free for non-commercial use with attribution; commercial use needs a license. Required notice: "This product uses the TMDB API but is not endorsed or certified by TMDB." | No (M5) |
| [MusicBrainz](https://musicbrainz.readthedocs.io/en/latest/musicbrainz_database/index.html) | Songs, recordings, versions | Core data CC0; supplementary data CC BY-NC-SA 3.0 | No (M5) |
| [AcoustID](https://en.wikipedia.org/wiki/AcoustID) | Audio fingerprint lookup | Free for non-commercial use | No (M7) |
| Chromaprint (`fpcalc`) | Computing fingerprints on your machine | [LGPL-2.1+](https://metadata.ftp-master.debian.org/changelogs/main/c/chromaprint/experimental_copyright); planned as a separate process, not linked into AIS | No (M7) |
| Paid recognition services (for example humming search or visual matches) | Optional steps | Priced by the provider; each call needs its own approval in the step queue | No (M6, M7) |

If you use AIS commercially, check each service's terms first.

## Download

The first pre-release under the new name is [v0.3.1](https://github.com/lead21pc/Authority-Integrity-Search/releases/tag/v0.3.1), with `ais-v0.3.1-windows-x64.zip` attached. Other builds are produced by the `windows-exe.yml` workflow as `ais-v<version>-windows-x64` artifacts. Run the executable inside; Windows SmartScreen may warn because it is unsigned. The app needs the [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). You can also [build from source](#build-from-source).

## First run

1. Open the **Hỏi đáp (pipeline cũ)** tab, then **Settings**, and add a provider profile. Enter an API key if the provider needs one; it is stored in Windows Credential Manager.
2. Select it as the **Main** profile and save.
3. Optional: add a Brave Search API key to enable web search.
4. Go back to **Bàn làm việc** (workbench). Open a sample case, or create your own with **Hồ sơ mới**.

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
Workbench (React) → step queue with cost cap → registry of niche modules, transforms,
source adapters, verifiers → Tauri native boundary → network / credentials / filesystem
```

Transforms only add to a case; they never rewrite what is there. Every claim a transform adds passes through the same evidence rules. The interface is React and TypeScript; the native side is Rust with Tauri 2.

## Data, credentials, and trust boundaries

| Destination | Data it may receive or store |
| --- | --- |
| Selected provider or fallback API | User messages, selected history/context, Application Context, task/protocol state, selected specialist guidance, and web evidence. |
| Brave | SEARCH queries, potentially derived from conversations. |
| READ URL hosts and accepted redirects | HTTP requests including URL paths/queries and connection information. |
| Local CLI and its services | Input passed through the CLI process; authentication and service processing belong to that CLI. |
| Local app-data | Settings, sessions and traces, `usage.json`, and backup/recovery/quarantine files when needed. If stored entries are unusable, the original history is kept as `sessions.skipped.<id>.json`. |
| Local SQLite database (`ais.sqlite3` in app-data) | Cases you create in the workbench and the full text of every page read, by sha-256, with a full-text index. Sample cases are never written. On first start, cases and pages from WebView local storage (key `ais.cases.v1`) are copied in once; the old copy is left in place. |
| Wayback Machine (archive.org) | The URL of a page whose site refused the app, to look up and read an archived copy. |
| Windows Credential Manager | Application-managed provider/Brave API keys associated with `secretRef`; Rust retrieves them for requests. |

The default app-data directory is `%APPDATA%\com.centralhub.app\`. The identifier and the Credential Manager service keep the old `com.centralhub.app` name on purpose, so settings, history, and saved keys carry over after the rename. `CENTRAL_HUB_APPDATA_DIR` overrides it for the application process. Starting the application again focuses the open window, because two processes would overwrite each other's history; a process with an overridden directory is exempt. Conversations, traces, and usage are local files, not an encrypted secret store. Deleting a conversation does not delete the usage ledger. The frontend/WebView and native IPC are trusted application components. Do not run a modified frontend or treat IPC as a sandbox for untrusted code. The native boundary has network, credential, filesystem, and local CLI execution privileges.

Application-managed keys are separated from settings. **Secrets you paste into chat may still be stored or sent to a provider.** Sessions, traces, and JSON exports can contain sensitive text, model output, and source content. Live reports/logs can include requests, outputs, traces, and profile information. Review and redact data before sharing; do not commit credentials, app-data, real exports, or live reports. See [SECURITY.md](SECURITY.md) for vulnerability reporting.

## Limitations

- Sample cases are still shown beside your own. Sample rows marked with brackets, such as `[Sản phẩm A]`, are placeholders that show structure only.
- A PDF is read from its text layer only; a scanned PDF without text is refused, not guessed.
- A Wayback Machine copy may differ from the live page; the read says so.
- The VI | EN switch at the top right changes the interface at once, in both tabs. Case content, source text, and your own words stay in the language they were written in.
- Compatibility with every provider, every model, and every Windows 10/11 version has not been verified.
- Budgets and timers cannot guarantee that a service stops billing after submission.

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

This runs `tauri build --no-bundle`. The default output is `src-tauri/target/release/central-hub-app.exe` (the executable keeps its old file name for now), unless the Cargo target directory is overridden. With `bundle.active = false`, the build does not create an installer, signing, or an updater.

By default, `pnpm test` uses fixtures, mocks, and loopback servers without contacting real providers, provided the opt-in variables in the [testing guide](docs/testing.md) are unset. Do not use `--ignored` for offline verification. Installing dependencies may require Internet access; offline testing here means testing without real provider services.

On GitHub, `ci.yml` tests and builds on Windows without real providers. `windows-exe.yml` builds the unsigned executable for version tags or on request and keeps it as a workflow artifact. Neither publishes a release.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution and regression expectations, the [testing guide](docs/testing.md) for opt-in tests that use real services, and [SECURITY.md](SECURITY.md) before reporting a vulnerability.

## License

Copyright (c) 2026 lead21pc. Distributed under the [Mozilla Public License 2.0](LICENSE). This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.

Central Hub 1.0.0 was released under the [MIT License](https://github.com/lead21pc/Authority-Integrity-Search/blob/v1.0.0/LICENSE), and that grant still applies to that release. The icon is an original project asset; see its [provenance record](src-tauri/icons/PROVENANCE.md).
