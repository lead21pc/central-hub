# Security

The current scope is source version `0.3.1` of Authority Integrity Search (AIS) on Windows. No patch timeline or older-version support commitment has been established. macOS/Linux are unsupported; compatibility across all Windows 10/11 versions has not been confirmed.

## Reporting

A private contact channel or GitHub private vulnerability reporting has not been confirmed for a standalone repository. Do not post secrets, personal data, sensitive proofs of concept, or undisclosed vulnerability details in public issues. If no private channel is available, ask the maintainer for a private contact method without including exploit details, then send the report through the agreed channel. Do not assume a security email address exists or private reporting is enabled.

Include the version/commit, Windows version, minimal reproduction with synthetic data, expected/actual behavior, and impact. Redact API keys, tokens, Authorization headers, private endpoints, usernames/personal paths, conversations, sessions/traces/exports, profiles, and live reports. Do not send complete app-data or credential stores. Revoke or rotate exposed keys through the issuing service.

## Trust assumptions

- The frontend/WebView and native IPC are trusted application components. Native commands have credential, filesystem, network, and process privileges. A modified frontend is not a fully sandboxed untrusted environment.
- User-selected endpoints receive request content and may receive the key bound to a profile. Configure only trusted endpoints; API fallback may change the data recipient.
- Local CLIs and their authentication/services are separate trusted dependencies. Do not run replacement executables from an untrusted PATH.
- Web content and model output are untrusted input. Execution contract checks, SSRF guards, and redirect validation do not prove correctness or absolute security.
- Application-managed API keys use Windows Credential Manager. Sensitive text entered manually may remain in conversations/traces/exports; app-data is not an encrypted secret store.

Review [data flow](README.md#data-credentials-and-trust-boundaries) and the [opt-in harnesses](docs/testing.md) before collecting logs.
