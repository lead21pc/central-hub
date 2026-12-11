# Central Hub icon provenance

- Asset: Central Hub — a central node with three connections.
- Canonical source: `src-tauri/icons/source.svg`.
- Created: 2026-12-11.
- The current icon was created specifically for Central Hub as an original, project-owned asset. The SVG was written directly using `rect`, `line`, `circle`, and flat colors. It does not use the previous icon as a basis, third-party logos/icons/brands, icon libraries, fonts, or embedded images.
- PNG/ICO outputs are generated from the canonical SVG using the project's existing Tauri CLI 2.13.0. Derived assets are not edited manually.
- The asset in current development and future releases is distributed under the project MPL-2.0 license in `LICENSE`; there is no separate asset license. The copy distributed with v1.0.0 remains under the MIT License granted for that release.

From the `Central-Hub-App` directory, generate into a temporary directory outside the repository:

```powershell
$iconTemp = Join-Path ([System.IO.Path]::GetTempPath()) ("central-hub-icons-" + [guid]::NewGuid())
pnpm tauri icon src-tauri/icons/source.svg --output "$iconTemp/generated"
'32x32.png','128x128.png','icon.png','icon.ico' | ForEach-Object {
  Copy-Item -LiteralPath (Join-Path "$iconTemp/generated" $_) -Destination (Join-Path 'src-tauri/icons' $_)
}
```

Copy only `32x32.png`, `128x128.png`, `icon.png`, and `icon.ico` from the generated directory into `src-tauri/icons/`. Do not add other platform outputs or temporary directories to the repository.
