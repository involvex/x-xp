# Changelog

## Unreleased

### Added

- **This PC volume info** — drive tiles show volume label plus free/total space
- **Empty Recycle Bin** — toolbar action permanently clears all items (with confirm)
- **Copy/move conflict prompt** — Replace, Skip, or Keep both when the destination name exists (optional apply to remaining)

### Fixed

- Dual-pane **Back/Forward** (Alt+←/→, mouse buttons) follows the focused pane
- Color **tags** stay attached after rename or move (including folder descendants and undo/redo)

## 0.2.4 — 2026-12-03

### Added

- **Filename search** — glob patterns (`*.png`, `report*`), type chips (All / Folders / Files / Images / Documents / Archives / Code), and streamed results past the old 200-hit cap (up to 2000)

## 0.2.3 — 2026-12-03

### Added

- **OS clipboard** — Copy/Cut place files on the Windows clipboard (`CF_HDROP` + Preferred DropEffect) so Explorer can paste; Paste reads Explorer/Desktop file lists
- **OS drop-in** — Drop files from Explorer or Desktop into a folder (Ctrl = copy, Shift = move; default copy)
- **OS drag-out** — Drag files from x-xp onto Explorer / Desktop (`tauri-plugin-drag`)
- **List virtualization** — Details / list / icons only mount visible rows
- **Release CI** — Pushing a `v*` tag builds MSI + NSIS and publishes a GitHub Release

### Changed

- Directory listing, search, and copy/move run off the UI async runtime (`spawn_blocking`)
- Drive list uses `GetLogicalDrives` instead of probing A:–Z
- Folder-size walks are cached and capped to a few concurrent jobs
- Transfer progress no longer re-renders the whole explorer tree

### Fixed

- Same-folder move no longer renames to `name (1)` when the only collision is the source itself
- Fast navigation no longer applies a stale listing or blanks the pane while loading
- Text preview reads only the capped byte range
- Arrow keys ignore toolbar buttons; Escape closes the context menu

## 0.2.2 — 2026-12-02

### Added

- **Address bar** — breadcrumbs and editable path (Ctrl+L / Alt+D); shown per pane in dual-pane
- **In-folder quick filter** — Ctrl+Shift+F opens a filter for the current listing

### Fixed

- Ctrl+Shift+F previously never opened the filter UI
- Ctrl+L / Alt+D bumped a focus nonce with no address bar mounted

## 0.2.0 — 2026-10-27

### Added

- **Tags** — edit/remove from context menu; full TagDef CRUD in Settings
- **File icon colors** by kind (folder, archive, image, code, …)
- **Who’s locking…** — File Locksmith CLI (`--json` / `--kill`) modal
- **Peek** — Ctrl+Space launches PowerToys Peek (Space / F4 keep in-app preview)
- **Open in Terminal** — involvex-term (`nt -d`) with Settings path override
- **About** in Settings (app name + version) and first-run “what’s new” toast
- Empty-folder / empty-search hints

### Changed

- Version bump to **0.2.0** (package, Tauri, Cargo)

### Fixed

- Terminal path probe prefers D:\ involvex-term install when present

## 0.1.0

Initial Windows explorer: tabs, dual-pane, preview, search, bookmarks, tags,
session restore, MSI default-handler install path, undo/redo, sidebar polish.
