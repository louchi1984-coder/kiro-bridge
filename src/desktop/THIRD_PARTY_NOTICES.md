# CC Switch

The app also uses original Rust code from CC Switch v3.20.4, commit
43e1d99084ed9b2f5dc252fd35c5adaf29d6876e:

- Complete, unmodified `src-tauri/src/proxy/providers/streaming.rs` and `proxy/sse.rs`.
- Extracted pure Desktop model validation, route allocation and profile-building functions from `claude_desktop_config.rs`.
- Extracted leading billing-metadata removal from `proxy/providers/transform.rs`.
- Extracted `web_search_results_from_action` from `proxy/providers/transform_responses.rs` for Kiro search results.

These files are in `src/cc-switch/upstream`, with per-file provenance and hashes in `manifest.json`. The stdio host, ACP adapter, HTTP lifecycle, JSON event collector and native UI are local integration code. The profile wrapper preserves upstream's egress configuration, which applies to both Code and Cowork. No upstream database, account pool or full Tauri application is included.

Pinned source: https://github.com/farion1231/cc-switch/tree/43e1d99084ed9b2f5dc252fd35c5adaf29d6876e

The Claude Desktop profile paths, deployment mode changes and metadata update behavior in profiles.js are adapted from CC Switch. The upstream Rust module was simplified and ported to JavaScript; the native UI and launchd controller are new.

Source: https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/claude_desktop_config.rs

Source blob: 7daf67f3afdf4818e4d8480eb3845286e6c758a7 (retrieved 2026-10-08).

MIT License

Copyright (c) 2025 Jason Young

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

# Kiro Account Manager

Token refresh dispatch/result handling and usage-response normalization are
adapted from chaogei/Kiro-account-manager, commit
8f11db50f64cc4faf3f9c0dff8eca543c01cdc15, under GNU AGPL version 3.
Modified on 2026-10-18. Original excerpts, license, source URLs, hashes and
modification notes are in `src/kiro-account-manager/upstream/`; adapted ESM
modules are in `src/kiro-account-manager/`. These files are also copied to
the app's `Contents/Resources/KiroAccountManager/` directory.

Source: https://github.com/chaogei/Kiro-account-manager/tree/8f11db50f64cc4faf3f9c0dff8eca543c01cdc15

The export-schema-to-CLI adapter, local credential storage, manual switching
and native UI remain Bridge code. No full Electron application, IDE auth-file
writer, device-ID modifier, auto-switcher or inference proxy is included.
This notice does not relicense the AGPL code under the CC Switch MIT license.
The local app continues to run from its associated Bridge source directory.

# Kiro CLI runtime

Default builds use Kiro CLI as an external runtime dependency. Explicit local
builds can include a separately obtained, unmodified official Kiro CLI.
Kiro CLI remains AWS software under its own terms, not this project's license.
Official distribution: https://cli.kiro.dev/
Manual downloads use the official release manifest, SHA-256 checksum and
platform signature checks. Windows uses MSI administrative extraction.
System-wide Kiro binaries are not replaced.
