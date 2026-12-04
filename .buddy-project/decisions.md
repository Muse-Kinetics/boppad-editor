<!-- buddy:visibility=public -->
# Decisions

Owner decisions were recorded 2026-08-01 at the start of the migration; see also `../MIGRATION-PLAN.md` (one level up, in `00_Editors/BopPad/`).

## License: MPL-2.0 (the MIT license was a mistake)

- Decision: relicense the whole workspace to **MPL-2.0**. Copyright holder **KMI Music, Inc.**; author credit **Andrej Hronco**.
- Rationale: the legacy repos carried MIT + `©2022 KMI Music, LLC`, but BopPad was never publicly released, so MIT was never an intentional public grant. MPL-2.0 matches the K-Board public track.
- Consequence: top-level `LICENSE` + `NOTICE`, per-file SPDX headers, and updated metadata. The relicensing takes full effect at the squash into the new public-track repo.

## Keep the jQuery UI — no React port

- Decision: do **not** port the editor to React. Keep the existing jQuery 3.6 + Bootstrap-sass UI.
- Rationale: a rewrite is high-risk and unnecessary; the goal is "consolidate + modernize + chunk," not "rewrite." Revisit only if a compelling need appears.
- Consequence: no `packages/editor-core` (unlike K-Board). The shared package (`packages/boppad-js-api`) is device/firmware logic only, not UI.

## Firmware is LOCAL-FIRST

- Decision: the editor flashes from the **bundled** `firmware/` copy; no web connection is required to function. Update *checks/reminders* flow through the GitHub Releases check once implemented — never a hard runtime web dependency.
- Rationale: same reliability contract as K-Board; users must be able to update firmware offline.
- Consequence: `firmwareUpdater.js` loads the bundled manifest + `.syx` via **XHR** (not `fetch`, which cannot read the desktop app's `file://` URLs), accepting HTTP status `200` *or* `0` (file://). Webpack copies top-level `firmware/` → `build/firmware`, and `sync-renderer.js` carries it into `renderer/firmware`.

## Firmware transfer: chunked with a between-chunk identity handshake

- Decision: replace the legacy single monolithic `output.send(wholeImage)` with a **chunked** send — split the `.syx` at `F0`/`F7` into its individual SysEx packets and send them one at a time, with an identity-request handshake between chunks (paced-only fallback if no bootloader input port is present).
- Rationale: the monolithic send relies entirely on USB flow control and drops packets / corrupts images on some systems (the same problem chunking fixed for K-Board). The `_cs128` payload is pre-chunked for exactly this. The between-chunk identity handshake is the "optional reliability strategy" documented in the firmware team's `mk_firmware_tester/sendsysex/docs/kmi_fw_update_process.md`, and its `chunkedSysExTransfer.h` (`sendChunkedFileToPort`) is the hardware-validated C++ reference.
- Consequence: the logic lives in `packages/boppad-js-api` (`splitSysexMessages` ported verbatim from K-Board + `sendChunkedFirmware`) and is unit-tested against the real image (566 packets, byte-preserving split, handshake ordering, abort-on-silence, paced fallback, AbortSignal cancel — 9/9 pass under `node --test`). **The end-to-end flash still must be verified on a physical BopPad** (bootloader input-port enumeration, identity replies between chunks, reboot+verify). See blockers.md.

## Canonical firmware source + shipping version

- Decision: the top-level `firmware/` directory is the single source of truth. Ship firmware **v3.0.4** — `firmware/BopPad Firmware v3.0.4_cs128.syx` (566 SysEx packets, header `F0 00 01 5F 7A 75 …`, KMI mfg id `00 01 5F 7A`, product `0x75`=117, chunk size 128) plus `firmware/BopPad_loadBootloader.syx` (11-byte enter-bootloader command) and `firmware/currentVersion.json`.
- Rationale: the legacy repos had diverged (Browser 3.0.2 / Desktop 3.0.1); 3.0.4 is the current chunked payload validated by the firmware tester. (Earlier notes said ~671 packets — the real count is 566.)
- Consequence: the manifest's `firmware.requestID` is the Universal Device Inquiry `F0 7E 7F 06 01 F7`, reused as the between-chunk identity probe; `bootloader.modeByte` = 9 distinguishes bootloader vs application in the identity reply.

## Publishing: GitHub Releases (reuse K-Board tooling)

- Decision: desktop artifacts publish to **GitHub Releases** (`Muse-Kinetics/boppad-editor`) via the electron-builder `github` publish provider and `publish-github.js`. Signing/notarization reuse K-Board's `release-mac.js` / `signWindows.js` / `@electron/notarize` + notarytool.
- Rationale: don't reinvent the release path; K-Board's is proven (including the mac channel-metadata-after-signing fix).
- Consequence: unified entitlements at `apps/desktop/build-assets/entitlements.mac.plist`; the legacy `notarize.js` + `BopPad Make DMG.sh` + `afterSign` hook are removed. `.env.example` documents `APPLE_KEYCHAIN_PROFILE`. (Web-editor hosting/deploy is not yet wired in this monorepo — see current-task.md.)

## electron-builder must stay on ^23.0.3

- Decision: pin `electron-builder` to `^23.0.3` (desktop devDependency). Do not bump to 24.x.
- Rationale: electron-builder 24.13.3's newer `7zip-bin` throws `ENOENT: chmod '.../7zip-bin/mac/arm64/7za'` during mac packaging. K-Board uses 23.6.0 successfully.
- Consequence: verified — `package-mac` produced a signed 167 MB universal DMG (`BopPad Editor-1.1.1-universal.dmg`) with regenerated `latest-mac.yml`. BopPad has no native node modules, so the removed `install-app-deps` postinstall is a no-op (its presence caused a "Cannot compute electron version" failure and was removed).

## contextIsolation hardening deferred (reverted)

- Decision: keep the desktop shell on `nodeIntegration: true` / `contextIsolation: false` with `require('electron')` in the renderer for now. Redo the preload/contextBridge hardening later with a DevTools session.
- Rationale: with `contextIsolation: true` / `nodeIntegration: false` the jQuery renderer painted **blank with no JS error surfaced**; reverting unblocked the migration.
- Consequence: an unused `apps/desktop/preload.js` remains in the tree as a starting point. NOTE: re-enabling `nodeIntegration` is auto-blocked by the safety classifier and required owner approval + a shell edit to `index.html`.

## Web editor hosting + deploy (scp/ssh, no PUBLIC_URL rewrite)

- Decision: the web editor is hosted at `https://files.keithmcmillen.com/products/boppad/editor/`, deployed over SSH to the host that serves it. Deploy with `apps/web/scripts/deploy-build.js` — scp `build/`'s contents over the top, **upload/overwrite only, never `--delete`**. Target comes entirely from env (`BP_WEB_SSH_SERVER`/`BP_WEB_SSH_LOCATION`, falling back to shared `KB_WEB_*`/`KB_*`), so no internal host path lives in the public-track source.
- Rationale: mirrors K-Board's proven web deploy. No-delete is mandatory because the live editor dir holds siblings the build never produces — `factoryPresets*.json`, `boppad-editor.png`, and the `mac/`/`win/`/`web/` + `BopPadEditorWIN.zip` installer assets — which must survive a deploy. The dev workflow (`start:web`, HTTPS :9000 / localhost secure context) and a plain `build` already worked; only the deploy half was missing.
- Consequence: unlike CRA-based K-Board, BopPad needs **no `PUBLIC_URL`/`build-for-deploy.js` step** — its build uses relative asset paths (`src="bundle.js"`, `firmware/…`), so one build is portable to the subdirectory. Key-based SSH to the deploy host is verified; the tooling is dry-run-verified but a first real (production-overwriting) upload still needs explicit owner approval. Note `app.js` still fetches `factoryPresets.json` and `checkFirmware.js` fetches the latest-version banner from the hosted path at runtime — non-blocking, but candidates to move to the bundled/GitHub-Releases flow later.

## Windows signtool must be a recent SDK build (10.0.22000.0, not 10.0.18362.0)

- Decision: `apps/desktop/signWindows.js`'s `SIGNTOOL_PATH` points at the Windows 11 SDK's signtool (`C:\Program Files (x86)\Windows Kits\10\bin\10.0.22000.0\x64\signtool.exe`), not the older `10.0.18362.0` build both this file and K-Board's copy originally hardcoded.
- Rationale: on the Windows release machine's actual cert store (which also holds several unrelated non-code-signing certs — VPN/device-trust certs, etc. — alongside the real `KMI Music, Inc.` Certum Code Signing cert), the old signtool's `/a` auto-select can't disambiguate and fails with "Multiple certificates were found," even though only one candidate actually survives EKU + expiry + private-key filtering. The newer signtool resolves it correctly with the exact same `/a` flag — no cert-pinning workaround needed. Confirmed this is the real cause (not a code-signing-approach problem) by testing K-Mix's independently-working `make-installer.ps1`, which uses `10.0.22000.0` + plain `/a` and signs successfully on this same machine.
- Consequence: don't try to fix cert ambiguity by pinning a thumbprint (`/sha1`) or filtering by subject (`/n`) — that was tried and works, but it's an unnecessary deviation from the proven K-Board/K-Mix pattern and adds a thumbprint that goes stale when the cert renews (2028-01-15). Just use a current-enough signtool. If this recurs on a different machine, check `signtool sign /a ... /debug` output for the EKU/expiry/private-key filtering steps — if it still can't disambiguate with a recent signtool, *then* consider pinning.
- Also fixed as part of the same investigation: **do all signtool testing through PowerShell, not Git Bash.** Git Bash's MSYS layer auto-converts single-slash flags (`/pa`, `/a`, etc.) into Windows paths (e.g. `/pa` → `C:/Program Files/Git/pa`), silently corrupting signtool invocations and producing misleading errors. This cost real debugging time before being caught. `child_process.exec`/`execFileSync` from Node are unaffected (they don't go through Git Bash's shell), so this only matters for manual/interactive signtool testing.

## `core.fileMode` must be `false` on this repo (matches K-Board)

- Decision: `git config core.fileMode false`, set locally on the Windows release machine's checkout (not a repo file — this doesn't travel with the repo, each fresh clone/machine needs it set).
- Rationale: the squash commit has several files at mode `100755` (executable) that aren't actually meant to be executable (plain `.eslintrc`, `.gitignore`, `.scss`, `.ttf` files) — an artifact of how they were staged during the original Mac-side `git init`/squash. Windows/NTFS checkouts report these as `100644`, and with `core.fileMode` at its default `true`, git treats that as a real diff on every single status check, masking genuine changes in a wall of mode-only noise. `.gitattributes` was already correct (byte-identical to K-Board's) — this was purely a local git-config gap, not a repo-content problem.
- Consequence: any other machine that clones this repo fresh on Windows should set `core.fileMode false` too if this noise reappears. Same fix SoftStep/QuNeo used for a similar Dropbox/Windows executable-bit problem — see the SOP.

## `.env` loading must be `__dirname`-relative, not cwd-relative

- Decision: `release-mac.js` and `publish-github.js` now load `.env` via an explicit path (`path.resolve(__dirname, "..", "..", ".env")`) instead of `require("dotenv").config()`'s cwd-relative default.
- Rationale: `.env` lives at the monorepo root, but both scripts run with cwd set to `apps/desktop` (however they're invoked — `npm run package-mac` from within `apps/desktop`, or via the root workspace mechanism, both land cwd there when the script body executes). Dotenv's default therefore looked for `apps/desktop/.env`, which doesn't exist — `APPLE_KEYCHAIN_PROFILE` would have silently been `undefined` the first time real notarization was attempted. Found while building VS Code tasks for these scripts, before it ever bit a real release.
- Consequence: this fix is invocation-path-independent — the mac notarization tasks in `.vscode/tasks.json` don't need any special env-loading wrapper (unlike the web-deploy scripts, which never self-loaded dotenv at all — see the VS Code Tooling section in commands.md).

## Git history: re-squash and force-push, don't replay deltas on top of the Mac commit

- Decision (2026-08-05): when the Mac-authored squash (`c3216be`, already pushed + tagged `v1.2.0` + released) and this machine's independent squash (`58e9204`, never pushed) turned out to share zero git history (`git fetch` reported "no common commits" — both are independent orphan roots, not a normal ahead/behind pair), the owner chose to re-squash once more from the fully content-reconciled working tree and **force-push over** `c3216be`, rather than reset to `origin/main` and replay the Windows-only deltas on top of it.
- Rationale: the release was hours old with nothing else forked from it, so rewriting was low-risk; a fresh single commit keeps the "one clean commit" property the whole squash effort was for, rather than accumulating a second commit on day one of public history.
- Consequence: new canonical commit **`e5ab1d6`** (root, no parent), message "BopPad Editor v1.2.0 — hardware-validated release (MPL-2.0)". `origin/main` and tag `v1.2.0` both force-pushed to point at it; verified the GitHub Release kept all 6 already-uploaded assets (moving a tag doesn't detach release assets). The old `c3216be` and `58e9204` are both superseded/orphaned. The Mac machine's local `main` is now stale relative to origin and needs `git fetch && git reset --hard origin/main` next time it's used. Every git-history-mutating command in this flow (commit, branch move, force-push, tag move) was blocked by Claude Code's auto-mode classifier even with explicit owner approval — the owner ran all of them directly via `!<command>`; see guidelines.md.

## No "monorepo" in public-facing text

- Decision (2026-08-05): drop the word "monorepo" from anything a user/contributor actually reads — `README.md` (title + intro), `NOTICE` (title), and the in-app `apps/desktop/build-assets/release-notes.md` v1.2.0 entry (shown in the desktop app's update-notification dialog).
- Rationale: owner's call — "monorepo" is an internal architecture term, not something end users or downstream contributors need described to them.
- Consequence: internal identifiers were deliberately left alone (not in scope): root `package.json`'s `name: "boppad-editor-monorepo"`, and dev-comments like "`.env` lives at the monorepo root" in `release-mac.js`/`publish-github.js`. If a future pass wants those gone too, that's a separate, larger rename (touches the npm workspace name), not a copy-only fix.

## Web deploy generates the online version-check manifest; it's not hand-maintained

- Decision (2026-08-06): `apps/web/scripts/deploy-build.js` now builds `products/boppad/firmware/currentVersion.json` (the file `checkFirmware.js` fetches to decide "is a newer version published") itself on every deploy, from `apps/web/package.json`'s `version` and root `firmware/currentVersion.json`'s `firmware.version`, and uploads it to that path (a sibling of the editor's own deploy target, not part of the build output).
- Rationale: this file had silently drifted since before the migration (still read `editor 1.1.1 / firmware 3.0.3` after the v1.2.0/3.0.4 release), causing a false "new firmware available" banner against a fully up-to-date device on the very first real deploy. Hand-maintaining a second copy of version numbers is exactly the kind of thing that drifts; generating it from the same sources of truth as the rest of the release can't.
- Consequence: every future `npm run deploy:web` keeps this file honest automatically. `chgrp` on the sibling `firmware/` directory can fail with "Operation not permitted" depending on the SSH user's group membership there — non-fatal by design (same upload-succeeds-regardless philosophy as the rest of the script), files still land world-readable via `scp`.

## Version display: paint immediately from build-time defaults, don't wait for a device

- Decision (2026-08-06): `apps/web/src/app.js` now calls `updateVersionDisplay()` unconditionally right after setting `globalThis.BOPPAD_EDITOR_VERSION`/`BOPPAD_FIRMWARE_VERSION`, instead of only from the device-connect (`firmwareeditorchecked`) and firmware-update-complete event handlers. The static placeholder text in `apps/web/index.html` (`editor: 1.1.1`, `firmware: 0.0.0`) was also corrected to match.
- Rationale: real bug found testing the v1.2.0 deploy — a fresh browser with **no BopPad connected** showed the raw hardcoded HTML placeholder forever, since nothing ever ran to overwrite it. This wasn't a caching issue (confirmed the live `bundle.js` was already correct); it was that the only code path which paints the Preferences-pane version text required a real device round-trip first.
- Consequence: the Preferences pane and browser tab title are now correct immediately on page load, independent of device connection; a later real device reply still corrects the firmware line if that specific unit is running something other than the bundled version. Both fixes together are defense-in-depth — even if a future release forgets to update the HTML placeholder again, the unconditional JS call will still self-heal it.

## NexusUI replaced by our own curve slider (2026-11-25)

- Decision: drop the `nexusui` dependency. The velocity-curve editor is now `apps/web/src/modules/curveSlider.js`, a canvas multislider (128 bars, drag to draw, gaps between pointer events filled in).
- Rationale: NexusUI's constructor starts an AudioContext and a ScriptProcessorNode clock at import, before our code runs. That node's callback segfaults the renderer (`blink::ScriptProcessorNode::DispatchEvent`). Stopping the clock and closing the context right after import (the first fix, 2026-11-24) still crashed on a page reload, so the only reliable fix was to never create the node.
- Consequence: no audio code in the bundle. We only ever used NexusUI's Multislider, so nothing else was lost.

## BopPad output waits for the port to open before sending (2026-11-25)

- Decision: `midi.js` wraps `send()` on the `BopPad` output port. If the port isn't open yet it calls `open()` and sends once that resolves; when it's already open, sends pass straight through.
- Rationale: sending to an output that's still opening makes Chromium queue the bytes and flush them in `MIDIOutput::DidOpen`, which segfaulted in the same `AccumulateArrayBuffersForAllWorlds` / `DOMArrayBuffer::IsDetached` frames as the audio crash. This happens on connect and at startup ("request device presets"), and it's the likely cause of the blank screen when a BopPad is plugged in. With the wrapper, 8 reloads with a BopPad attached ran clean; before it, the editor crashed within 5.
- Consequence: the underlying Chromium bug is still in Electron 28, so other triggers may exist; upgrading Electron is the real fix. The firmware chunk transfer uses the separate `BopPad Bootloader` port and isn't wrapped, but the enter-bootloader command goes to `BopPad`, so a firmware update should be re-run on hardware before release.

## Window drag region is only the 44px title bar strip (2026-11-24)

- Decision: no `-webkit-app-region: drag` on `body.electron` or `.container`. A fixed `.titlebar-drag` element (44px, only under `.electron`) is the drag handle.
- Rationale: since Electron 28 a drag region on macOS swallows clicks, so anything that isn't a button, input or SVG stopped responding (GitHub #1). Windows gets a framed window where the CSS does nothing, which is probably why Windows testing of 1.2.0 didn't catch it.
- Consequence: new clickable elements don't need `no-drag`, but you can't drag the window from empty space lower down anymore. The old `no-drag` rules are harmless and left in place.

## release-mac.js writes app-update.yml itself (2026-11-24)

- Decision: after the `--dir` universal build, `release-mac.js` writes `Contents/Resources/app-update.yml` (`build.publish[0]` plus `updaterCacheDirName`) before signing. `--skip-build` fails if the file is missing.
- Rationale: electron-builder 23 only writes it on mac when the targets include dmg or zip. The `--dir` plus `--prepackaged` flow has neither, so 1.2.0 for Mac shipped without it (GitHub #2).
- Consequence: Mac updates should work from the next release. Confirmed as far as the build goes: the notarized 1.3.1 DMG carries `Contents/Resources/app-update.yml` (2026-12-03). Running Check for Updates from an installed build is still untested. 1.2.0 Mac users have to update by hand once.

## Curve library: local saved curves plus the device's four slots in one menu (2026-11-25)

- Decision: saved curves live in localStorage (`_boppadcurve_<name>`, `curveLibrary.js`) and work offline. The User Tables window has one curve menu: a User group with saved curves and a Device group with the BopPad's User Table 1 to 4, matching how the main preset menu groups presets. Sending uses destination buttons 1 to 4, like preset destinations. Import/export is a `boppad_curves.json` file; exact duplicates are skipped and name clashes get a suffix. Old `_boppadusertables_User_Table_N` entries are migrated once as "User Table N (saved)".
- Rationale: owner wants to build curves offline and apply them to several BopPads. Single curves only, no 4-slot sets (owner's call). The web and desktop editors have separate localStorage, so the file is how curves move between them.
- Consequence: sending updates the in-memory slot directly instead of clearing and re-requesting the device's tables, which is what used to break the window with no device connected. The old slot dropdown never worked at all: its handler was bound to `.modal.usertables` before that class existed.

## Version 1.3.0 for the test build and the release (2026-11-25)

- Decision: the customer test DMG is 1.3.0 (owner's call), not a beta number.
- Consequence: if anything changes after testers get it, the public release needs a new number (1.3.1), because their updater won't offer a second 1.3.0.

## Buddy source of truth

- Decision: `.buddy-project/` is the canonical operational memory. `CLAUDE.md` and `.github/copilot-instructions.md` are adapters only, one per assistant convention.
- Rationale: same model as K-Board — agent-specific instruction files exist because each tool auto-loads its own filename, not because they hold independent content.
- Consequence: when project truth changes, update `.buddy-project/` and `README.md` first; refresh adapters only if their pointers are wrong — never duplicate durable content into them.

## Windows firmware update: reload the renderer to reacquire MIDI ports (2026-12-01)

- Decision: when a MIDI port the firmware update needs never joins this document's Web MIDI port list, park the update's stage in `sessionStorage`, reload the renderer, and resume from the other side. `firmwareUpdater.js` does this at both re-enumeration points (into the bootloader, and back out of it); `midi.js` calls `resumeFirmwareUpdate()` once per load, after it knows what is connected.
- Rationale: a firmware update takes the BopPad off the USB bus and back on twice, and on Windows each of those gives the live document the device's new MIDI **input** and never the matching **output**. It is not a race and not a hardware fault: with the device sitting in the bootloader, rtmidi's `midiprobe` lists `BopPad Bootloader` on both the input and the output side, while `navigator.requestMIDIAccess()` in the running renderer reports the input only, 12 outputs instead of 13, and a `statechange` event for the input alone. Waiting does not help (observed unchanged after 270 seconds), and a second `requestMIDIAccess()` in the same document returns the same stale map. A reload fixes it because dropping the document releases the last MIDI client, so Chromium rebuilds its port list for the next one. A freshly launched app sees both ports immediately, which is why this never reproduced by restarting the editor.
- Consequence: Windows updates now cost two renderer reloads and complete in about 60 seconds, verified three times end to end on a physical BopPad (enter bootloader, 566 chunks with the identity handshake, reboot, verify `modeByte`, "Your BopPad is up to date"). The reload is a **fallback**, not the new normal path: each site waits up to 4 seconds for the output first and continues in-session when it arrives, so macOS (and any platform whose output enumerates) keeps the single-document behaviour it was validated with. Both reloads are preceded by a parked stage, so losing `sessionStorage` fails the update loudly rather than resuming into an editor that has forgotten it was mid-flash.
- Related: the `enable-midi-manager-dynamic-instantiation` and `use-winrt-midi-api` switches that `apps/desktop/index.js` sets for win32 are **no-ops on Electron 28**. Neither switch name exists anywhere in the Electron 28 binary; they were removed from Chromium long before it. The 2026-08-05 note in current-task.md treats the first one as the reason the desktop app worked where a browser tab did not, so that explanation no longer holds on this Electron.
- Rejected: `--enable-features=MidiManagerWinrt`. Chromium's WinRT MIDI backend is compiled into Electron 28 and does enumerate both ports, but it never delivered the bootloader's SysEx identity replies, so the transfer aborted at chunk 2 of 566. Fixing enumeration by losing SysEx input is not a trade worth making.

## Every firmware-path send waits for its port to be open (2026-12-01)

- Decision: `firmwareUpdater.js` sends only on ports whose `open()` has already resolved, via a local `openPort()` helper, at all four send sites (identity request, enter bootloader, chunked image, post-update verify).
- Rationale: the module builds its own `webmidi()` over the raw `MIDIAccess`, so `midi.js`'s send-when-open guard on the main `BopPad` output never covered it. The old code called `bootOutput.open()` without awaiting it and then pushed chunks immediately, and that crashed the renderer outright at the start of the transfer, which is the same `blink::MIDIOutput::DidOpen` fault 1.3.0 fixes for the main port. The bootloader ports are the most exposed case in the app, because they are always only milliseconds old.
- Consequence: the crash is gone and the chunked send runs to completion. `pollPort()` also takes a timeout now and rejects with the port name when it expires, so a port that is never coming surfaces as a failed update with a readable message instead of a progress dialog that sits on the same number forever. That silent infinite poll was the whole visible symptom: "it didn't detect the bootloader".

## The "Install Windows MIDI Services" menu item is gone (2026-12-01)

- Decision: owner's call, remove `Hardware > Install Windows MIDI Services` from the desktop menu. Taken out along with its now-unused `isWin` and `windowsMidiServicesURL` constants in `apps/desktop/modules/templateMenu.js`.
- Nothing depended on it: it opened Microsoft's "get latest" page in the default browser and never touched the editor's MIDI path, which talks to Chromium's WinMM backend whether or not Windows MIDI Services is installed.
- It was added in 1.2.0 as the Electron equivalent of the Qt editors' Help-menu item. Those are separate codebases, so whether the same item should go there is a separate call in those repos.
- The v1.2.0 entry in `apps/desktop/build-assets/release-notes.md` still mentions the item. Left alone: it is an accurate record of what 1.2.0 shipped, and 1.2.0 installs still have it.

## Hot-plug on Windows: why it broke, and rebuilding the port list (2026-12-01)

This supersedes the earlier 2026-12-01 entry above, which described the symptom correctly and the cause only partly.

- **Symptom.** Unplug a BopPad and plug it back in and the editor was dead until it was restarted: the device showed as connected, nothing could be sent to it, and `Hardware > Update Firmware` returned without so much as a dialog. Worked for years before this; not caused by anything in this codebase.
- **Cause, from Chromium's source and confirmed on the bench.** `MidiManagerWin::UpdateDeviceListOnTaskRunner` (media/midi/midi_manager_win.cc) enumerates `midiInGetNumDevs()` and `midiOutGetNumDevs()` **once per device-change event, with no retry**, and carries its author's own warning: "This method may run before internal MIDI device lists that Windows manages were updated... we may want to retry device check later". `OnDevicesChanged` acts only on `DEVTYPE_UNKNOWN` and explicitly discards `DEVTYPE_AUDIO`, and a USB MIDI device is an audio-class device, so there is often no second notification either. A device re-enumerating on USB registers its input endpoint and its output endpoint a moment apart, so that single look catches the input and misses the output, permanently.
- **Evidence the port is never actually missing.** With the editor live and holding the input and no output: rtmidi's `midiprobe` lists both; a newly launched editor lists both; and creating one unrelated MIDI endpoint (a Windows MIDI Services loopback) made Chromium re-enumerate and the BopPad output appeared in the **live** document 1.9 seconds later. Windows had it the whole time; only Chromium's cached list was wrong.
- **Decision.** When a reconnecting BopPad's input is present and its output is not after a short grace, reload the renderer. A newly built MIDI manager enumerates correctly, and nothing cheaper does. Implemented as `scheduleHotplugRecovery()` in `apps/web/src/modules/midi.js`, triggered from the MIDIAccess statechange handler and from `portStatus`, guarded so it cannot run during a firmware update and cannot reload twice for one reconnect.
- **Consequence, and it is a real one.** The reload costs whatever is unsaved in the editor: localStorage holds saved presets and curves, not the working edit buffer. It is still strictly better than what it replaces, which was a dead editor that had to be restarted by hand, losing the same work. The lossless version is in blockers.md.
- **Rejected: Chromium's WinRT MIDI backend** (`--enable-features=MidiManagerWinrt`). Its DeviceWatcher does handle dynamic arrival properly, and it is compiled into Electron 28. But it delivers no SysEx input: retested 2026-12-01 with both bootloader ports enumerated and all 566 chunks going out, and not one identity reply came back.
- **Rejected: releasing this document's MIDI session and taking a new one.** It would have been lossless, and it does not work. Blink keeps a `MIDIAccess` alive for the life of its document, so dropping every reference to it and the ports, and collecting (the desktop build can ask V8 directly), does not release the session: the next `requestMIDIAccess()` is handed the same stale list. Measured twice over real cable pulls. An early result that suggested otherwise was a false positive, from a device-change event refreshing the list during the test.
- **Hardware validation (2026-12-01).** Three real cable pulls. Each time the editor saw the input return without its output, reloaded about two seconds later, and was fully reconnected in four to six seconds: both ports present, `data-connected` true, device UI re-enabled, device presets re-downloading. On macOS both ports return promptly, the grace wait is satisfied and no reload happens, so that platform keeps the behaviour it was validated with.
## The editor's MIDI session lives in a child frame (2026-12-01)

- **Decision.** The editor document does not hold a `MIDIAccess`. `apps/web/midi-frame.html` does, and `apps/web/src/modules/midiSession.js` presents it to the rest of the editor as something MIDIAccess-shaped, with MIDIPort-shaped ports, over `postMessage`. When a device re-enumerates and leaves the port list wrong, the editor replaces that frame and gets a freshly enumerated list, keeping its own document and everything unsaved in it.
- **Why a frame is the only place that works.** Chromium's Windows MIDI backend enumerates devices once per device-change event and never retries, so a USB re-enumeration can have its input registered and its output missed for good (the full account is in the hot-plug entry above). The cached list belongs to a MIDI manager in the browser process which is rebuilt only once its last client has gone. A document cannot drop its own MIDI session, because Blink keeps a `MIDIAccess` alive for the life of its document: measured on 2026-12-01 over two real cable pulls, releasing every reference to the access and its ports and collecting still produced the same stale list. A frame can simply be removed, and then it can.
- **What the editor was spared.** `webmidi.js` is the single place ports are looked up, so `midi.js`, `firmwareUpdater.js` and the rest were left almost untouched. The proxy covers what they actually use: `inputs`/`outputs` as live Maps, `addEventListener('statechange')` with `event.port`, and per port `send`, `open`, `close`, `addEventListener('midimessage')`, `onmidimessage`, and the name/type/id/state/connection fields.
- **Details worth keeping.**
  - The frame carries **no `allow` attribute**. Web MIDI's Permissions Policy default allowlist is `self`, which a same-origin frame satisfies, while an explicit `allow="midi"` resolves `'src'` against the frame's own origin, which is opaque under `file://`, and Chromium then refuses with "Midi has been disabled in this document by permissions policy". Measured both ways.
  - Ports are opened in the frame before anything is sent to them, and sends queue per port behind that open. This is where the `blink::MIDIOutput::DidOpen` segfault guard now lives, covering every port rather than only the ones each caller remembered.
  - Input is forwarded only from ports something has actually asked to listen to, so an unrelated device's traffic never crosses the channel. Asking to listen opens the port, which is what Web MIDI does anyway.
  - A timestamp means nothing across documents, since the frame has its own time origin, so a send carries a delay from now and the frame turns it back into a timestamp.
  - The frame only accepts messages from its embedder and the editor only accepts messages from its own frame.
  - `midi-frame.html` is deliberately standalone, copied rather than bundled by both webpack configs, so it behaves identically from `file://` and over https.
- **Consequence: the reload is gone from the normal paths.** A hot-plug now recovers in about one and a half seconds with nothing lost, and the firmware updater recovers the same way at both of its re-enumeration points, so an update no longer reloads mid-flight. The reload-and-resume path is kept as a last resort behind both, and the parked-stage machinery with it, since it is proven and costs nothing to leave in place.
- **Hardware validation (2026-12-01).** A full firmware update with no reload at all: entry from a half-connected bootloader recovered in 1.9s, 566 chunks and 566 identity handshakes through the frame in 37s (no slower than direct), post-reboot recovery in 1.7s, complete at 53s with firmware 3.0.4 read back and presets rebuilt. The browser build over https runs the same way: one session frame, both ports, a 19-byte identity reply round-tripped through the frame. Desktop suite 12/12, Chrome web suite 7/7.

## The Windows `chrome://flags` advice and the dead MIDI switches are gone (2026-12-01)

- Removed: the `windows-warning` paragraph in `apps/web/index.html`, the branch that showed it in `app.js`, its three rules in `_section-presets.scss`, and the two `enable-midi-manager-dynamic-instantiation` switches in `apps/desktop/index.js` (plus the `os` require and commented WinRT block that were left stranded there).
- **It was being shown.** The gate was `navigator.appVersion.match(/.*Chrome\/([0-9\.]+)/)[1] < "61"`, a string comparison, and `"158.0.0.0" < "61"` is true, so the advice displayed on every current Chrome and Edge rather than only below Chrome 61. The same expression throws a TypeError on a Windows browser that is not Chrome, where `match()` returns null.
- **It could not be followed.** No such flag in Chrome 158 (checked against the live flags page: the only MIDI flag left is `use-winrt-midi-api`) and the name is absent from Electron 28's binary.
- **And it asked for the opposite of what the editor now needs.** MIDI manager dynamic instantiation is Chromium tearing the manager down with its last client and building a fresh one for the next, which is exactly what lets a new session frame enumerate a reconnected device. Disabling it, if that were still possible, would break hot-plug recovery.
- Nothing replaced it. The only true Windows-specific advice left is not to enable `use-winrt-midi-api`, which does still exist and does break firmware updates (it delivers no SysEx input), and that belongs in support notes rather than the UI. It is recorded in the comment where the switches used to be.

## macOS validation of the frame-held MIDI session (2026-12-01)

The Mac session applied the Windows patch to 64c8c7e on macOS 26.3 and tested it on a BopPad. The session frame is now validated on both platforms.

- **Firmware flash passes.** About 40 seconds end to end: enter bootloader at +2.0s, bootloader mode confirmed at +5.2s, chunk phase +5.2s to +39.4s so 34 seconds through the proxy (37 seconds on Windows, so no cost), back on the app port at +39.4s, verified with "firmware current: 3.0.4" and "update complete". The bootloader port matched by name under CoreMIDI. No segfaults.
- **The recovery path never fired on macOS, as predicted.** No "reacquired" lines, no "taking a new MIDI session", and one page load for the whole session: both of the flash's re-enumerations handed the document its ports promptly, so nothing needed recovering. That is the platform difference the whole design turns on, now measured rather than assumed.
- **Hands-off checks** (reported earlier the same day): clean build with the frame in `renderer/`, startup through the frame, exactly one session frame, `SessionAccess`, CoreMIDI naming the device exactly `BopPad` in both directions so `webmidi.js`'s exact match holds, thru outputs opened inside the frame, correct version display, and the timestamp translation working for solo and user tables.
- **Preset send, MIDI thru and hot-plug were confirmed by the owner's own use, not from a log.** Worth recording as exactly that: the instance being logged was not the one he unplugged, so for macOS "a replug reconnects" rests on his observation. The reasoning behind it is sound and consistent with everything measured: the recovery only runs when the device's input is present and its output is missing, and macOS returns both.

## Release asset names are hyphenated, never spaced (2026-12-03)

GitHub rewrites a space in a release asset name to a dot. An asset uploaded as `BopPad Editor Setup 1.3.1.exe` is served as `BopPad.Editor.Setup.1.3.1.exe`, while `latest.yml` still asks for the name it was built with, so `electron-updater` gets a 404 and the update is silently invisible to users.

- **v1.2.0 shipped with exactly that mismatch on Windows.** Its published `latest.yml` names `BopPad-Editor-Setup-1.2.0.exe` while the asset is `BopPad.Editor.Setup.1.2.0.exe`. The Mac channel escaped it only because someone hand-edited that one yml to the dotted name. This is the most likely explanation for Check for Updates never having been confirmed working from an installed build.
- **Fixed at the source, not at upload time.** `nsis.artifactName` and `dmg.artifactName` in `apps/desktop/package.json` now produce `BopPad-Editor-Setup-${version}.${ext}` and `BopPad-Editor-${version}-${arch}.${ext}`, so the built file has no space to mangle.
- **One source of truth.** `apps/desktop/artifact-names.js` expands those same templates for `release-mac.js` and `publish-github.js`, so the built file, the channel file and the uploaded asset cannot drift apart. It throws on a name containing a space.
- **Checked before every upload.** `publish-github.js` now refuses to run unless the channel file's `url` and `path` name the exact installer being uploaded, at the same byte size, for the same version. Verified against four deliberate failures: the dotted v1.2.0 name, a stale size (a channel not regenerated after signing), a leftover previous version, and an unset `artifactName`.
- Rejected: hand-editing both ymls to GitHub's dotted names each release, which was the de facto 1.2.0 practice. It has to be redone every time, by whoever remembers, and it depends on GitHub's mangling rule staying the same.
- v1.3.1 was uploaded under the hyphenated names before the scripts were fixed, by staging renamed copies and editing the url and path in `latest-mac.yml`. The DMG bytes were never touched, so its sha512 and its stapling are intact.
