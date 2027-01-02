# Testing harnesses

## Default tests do not use real providers

`pnpm test` runs Vitest with mocks, fixtures, and HTTP loopback servers. The three groups below use `it.runIf` and are skipped unless their opt-in variables are set. `cargo test --locked --manifest-path src-tauri/Cargo.toml` skips Rust `#[ignore]` tests. Offline verification needs no API key, Brave access, or CLI login, and does not verify real providers/models. Installing dependencies may still require network access.

Before offline testing, ensure `CENTRAL_HUB_API_BINARY`, `CENTRAL_HUB_LIVE_BINARY`, and `CENTRAL_HUB_COMPAT_DATA` are unset. Do not use `--ignored` or `--include-ignored` in CI.

## Baseline of the old pipeline (in the app, 0.2.0)

The **Đo baseline** tab runs ten fixed cases (`src/measure/baselineCases.ts`) through the old pipeline in the desktop app, on an API profile you pick whose model has a price on file (CLI profiles are not offered), with the key from Windows Credential Manager. Nothing is set by environment variable and no key is copied anywhere. It **consumes API credit and Brave queries**: the tab shows the estimate before you approve the run, and each case stops as soon as reported usage passes the $1 cap. Usage is added to the usage ledger. The report (Markdown and JSON) counts the four failures from each turn's trace with code heuristics (`src/measure/baseline.ts`) and lists every flag with what it saw. It includes the answers: review it before sharing.

## AIS loop (offline, 0.3.0)

`src/core/__tests__/m3AisLoop.test.ts` checks the loop with a fake model, fake search, and fake pages, so it needs no key: snippets never support a verdict, a quote from another page or an invented quote is dropped, a page is sent to the model only once (also under another URL), a long page stopped by the cap records how many parts were sent, copies on two sites count as one source, quotes on both sides give CONFLICTED, the page reader's 403 retry, Wayback fallback and PDF path, prompt-cache pricing and request shape, and the one-time SQLite migration. Rust tests cover PDF text extraction and the SQLite store (`ais_store`). Nothing here calls Brave, OpenAI, or archive.org.

## AT and package rules (offline, 0.4.0)

`src/core/__tests__/m4AtRules.test.ts` uses the same fake model, search and pages: the three rule files validate, a vague request gives a TaskSpec draft with its missing fields marked and the loop waits until you approve or dismiss it, an allergy is forced to HARD with its words whatever the model said, approving moves the niche only while the case has no evidence, a venue whose page names a shrimp dish is excluded for a HARD shrimp allergy with a checked quote and the reason, a page that does not name the allergen leaves it unknown, an offer over a HARD price limit is excluded while a price whose quote is not in the page is dropped, sales channels are covered with `site:` queries, and the fallback from AT's smaller model happens only when the endpoint does not serve it. Nothing here calls Brave or OpenAI.

## Real API: initial resolution

Source: `src/hub/__tests__/specialistApiLive.test.ts` and Rust helper `http_net::tests::live_initial_resolution_api_request`.

| Variable | Meaning |
| --- | --- |
| `CENTRAL_HUB_API_BINARY` | Path to the **Rust test executable**, not the app EXE. Setting it enables the API group. |
| `CENTRAL_HUB_API_PROFILE` | Existing `openai-compatible` profile ID from settings. |
| `CENTRAL_HUB_API_REPORT` | JSON report output path. Choose a location outside the source tree and create its parent directory first. |
| `CENTRAL_HUB_API_REQUEST` | Temporary request file passed to the Rust helper by the harness; no manual setting is needed when running Vitest. |

The harness and helper read `%APPDATA%\com.centralhub.app\settings.json`. The helper uses real credentials from Windows Credential Manager and validates profile/endpoint binding. The application's `CENTRAL_HUB_APPDATA_DIR` does not override this settings path. This group makes at most three API calls for three initial resolutions, stopping before specialist reevaluation; **it may consume API credit**. Reports include instructions, messages, model output, usage, profile information, and errors. Review and redact them before sharing through Git or public issues.

## Real model through Codex CLI

Source: `src/hub/__tests__/informationLive.test.ts` and Rust helper `cli_bridge::tests::live_information_core_request`.

| Variable | Meaning |
| --- | --- |
| `CENTRAL_HUB_LIVE_BINARY` | Rust test executable; setting it enables the real-model smoke group. |
| `CENTRAL_HUB_LIVE_CASES` | Comma-separated case IDs. Unset means all cases; for example, `stable` limits execution to one case. |
| `CENTRAL_HUB_SMOKE_REQUEST` | Temporary request file passed to the Rust helper by the harness. |

This group reads `%APPDATA%\com.centralhub.app\settings.json`, requires a `cli-codex` Main profile, and needs an installed CLI in PATH with its own authentication. It uses the production adapter/native transport and may consume subscription quota or incur charges according to the CLI account. The application credential store does not sign into the CLI. SEARCH/READ use controlled observations or unavailable tools in this smoke test; **this does not verify real web access**. Console output prefixed `LIVE_SMOKE` may contain input, answers, tasks/decisions, traces, and errors. Collected logs are sensitive data too.

## Real local data: compatibility

`CENTRAL_HUB_COMPAT_DATA` enables the test in `src/hub/__tests__/informationCore.test.ts` and points to a directory containing an existing `sessions.json`. The test reads and normalizes it in memory, compares session/message counts and content, and does not write the file, call providers, or consume API credit. Data may contain real conversations and may appear in assertion failures. Prefer a redacted copy outside the source tree; do not commit the copy or logs.

## Explicit opt-in

These are optional instructions, not default verification steps. Proceed only after accepting the costs and data destinations for the relevant group:

1. Build the test executable without running tests: `cargo test --locked --manifest-path src-tauri/Cargo.toml --no-run`. Use the library test `.exe` path reported by Cargo that contains the helper above, not the application EXE or the `main` test executable.
2. For API tests, set `CENTRAL_HUB_API_BINARY`, `CENTRAL_HUB_API_PROFILE`, and `CENTRAL_HUB_API_REPORT` in the PowerShell session used for that run. For Codex, set `CENTRAL_HUB_LIVE_BINARY` and optionally `CENTRAL_HUB_LIVE_CASES`. Check settings/accounts first; do not copy keys into harness variables.
3. Run the specific group: `pnpm test -- src/hub/__tests__/specialistApiLive.test.ts` or `pnpm test -- src/hub/__tests__/informationLive.test.ts`. The harness invokes the Rust helper with `--ignored --exact`; do not run all ignored tests.
4. For compatibility, set only `CENTRAL_HUB_COMPAT_DATA`, then run `pnpm test -- src/hub/__tests__/informationCore.test.ts`.
5. Unset opt-in variables afterward or close that terminal. Review and redact reports/logs before sharing.

Rust also contains ignored probes for live subscription, account/environment, and Codex processes. They are outside offline qualification. Do not use `cargo test -- --ignored` as a default safe test suite.

## Desktop fixture without real services

`node scripts/m62-desktop-fixture.mjs` creates temporary app-data and a loopback server, then prints their paths/endpoint. Set `CENTRAL_HUB_APPDATA_DIR` for the application process to that temporary directory and open the desktop application to check the UI; the fixture needs no API key. This override is separate from the fixed settings paths of the model harnesses above. Stop the fixture when finished; do not commit its temporary directory or generated data.
