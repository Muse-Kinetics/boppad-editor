# Releasing the BopPad Editor

Desktop releases are published to **GitHub Releases** on
`Muse-Kinetics/boppad-editor`. The desktop app's auto-updater
(`electron-updater`) reads from there, because `apps/desktop/package.json`
declares the GitHub publish provider:

```json
"build": { "publish": [{ "provider": "github", "owner": "Muse-Kinetics", "repo": "boppad-editor" }] }
```

Core principle (same as the K-Board editor): **build and test the installers
locally, then publish the exact artifacts you tested.** Nothing is uploaded during
the build — publishing is a separate, deliberate step.

## Asset names must never contain a space

GitHub rewrites a space in a release asset name to a dot. An asset uploaded as
`BopPad Editor Setup 1.3.1.exe` is served as `BopPad.Editor.Setup.1.3.1.exe`,
while `latest.yml` still asks for the name it was built with, so
`electron-updater` gets a 404 and nobody ever sees the update. v1.2.0 shipped
with exactly that mismatch on the Windows channel.

So the artifact filenames are hyphenated at the source, in the `artifactName`
templates in `package.json`:

```json
"nsis": { "artifactName": "BopPad-Editor-Setup-${version}.${ext}" },
"dmg":  { "artifactName": "BopPad-Editor-${version}-${arch}.${ext}" }
```

`artifact-names.js` expands those same templates for `release-mac.js` and
`publish-github.js`, so the built file, the channel file and the uploaded asset
cannot drift apart. It throws if a name contains a space, and
`publish-github.js` refuses to upload unless the channel file's `url` and `path`
name the exact installer being uploaded, at the same byte size, for the same
version. Do not work around those checks by renaming an artifact by hand.

## Prerequisites

- Node 24 (`nvm use`), a clean `npm install`.
- The `gh` CLI, authenticated with write access to `Muse-Kinetics/boppad-editor`.
- **macOS builds:** the `Developer ID Application` signing identity in your
  keychain, and `APPLE_KEYCHAIN_PROFILE` set to a stored `xcrun notarytool`
  profile (keep it in a gitignored `.env`).
- **Windows builds:** a local `signtool.exe` (see `signWindows.js`).

Before any release: bump the version in the app `package.json` files, update the
changelog, and confirm the version is strictly greater than everything already
published.

## macOS

Run from `apps/desktop`:

```bash
# 1. Build a signed, notarized, stapled universal DMG (does NOT publish)
npm run package-mac-dist
#    → release/BopPad-Editor-<version>-universal.dmg (+ .blockmap, latest-mac.yml)
#    For a quick local check without notarization: npm run package-mac

# 2. TEST IT: mount the DMG, install, launch, verify it runs.

# 3. Publish the tested artifacts to a GitHub Release
npm run publish-github-mac -- --draft
```

`package-mac-dist` regenerates `latest-mac.yml` and the blockmap from the *final*
signed+stapled DMG, so the auto-update checksums always match the shipped file.

## Windows

Run from `apps/desktop` on a Windows machine:

```bash
# 1. Build a signed NSIS installer (does NOT publish)
npm run package-win
#    → release/BopPad-Editor-Setup-<version>.exe (+ .blockmap, latest.yml)

# 2. TEST IT: run the installer, launch the app, verify signatures:
#    signtool verify /pa /all /v "release/BopPad-Editor-Setup-<version>.exe"

# 3. Publish the tested artifacts to the same GitHub Release
npm run publish-github-win -- --draft
```

## Going live, and checking that the updater can actually see it

Both platforms upload to the same `v<version>` release. Publish only once mac
and win assets are both on it, or the first platform to poll will be offered an
update it cannot download.

A draft is not visible and nothing auto-updates to it, so stage as a draft, then
publish deliberately. **Only the owner publishes a release, and only the owner
creates or moves the tag.** A draft release does not create the tag; publishing
it creates `v<version>` at the target commit.

```bash
gh release view v<version> -R Muse-Kinetics/boppad-editor --json assets \
  --jq '.assets[] | "\(.size)\t\(.name)"'   # names must match the channel files
gh release edit v<version> -R Muse-Kinetics/boppad-editor --draft=false
```

Once it is live, confirm the two URLs `electron-updater` will actually request
resolve. This cannot be checked while it is a draft, because draft assets are
not served from the `releases/download/` path:

```bash
BASE=https://github.com/Muse-Kinetics/boppad-editor/releases/download/v<version>
for f in latest.yml latest-mac.yml \
         BopPad-Editor-Setup-<version>.exe \
         BopPad-Editor-<version>-universal.dmg; do
  curl -sI -o /dev/null -w "%{http_code} %{url_effective}\n" -L "$BASE/$f"
done
```

Four `200`s means the updater can reach everything. Anything else means the
asset name and the channel file disagree, which is the v1.2.0 failure.

## Notes

- `publish-github-*` upload to the release tagged `v<version>`, creating it if
  needed. Re-running replaces that platform's assets, so mac and win can be
  published independently to the same release.
- Each platform's artifacts are built on that platform, so one machine's files
  have to reach the other. Use `scp`, and check the SHA-256 on both ends before
  publishing a file you did not build yourself.
- Publishing is done via `gh` (not electron-builder's build-time `--publish`) so
  the notarized/tested mac DMG is exactly what ships — electron-builder would
  otherwise upload the DMG before notarization.
- Firmware is bundled locally (`firmware/`, chunked `.syx`); it is not a runtime
  web dependency. Update *checks* flow through the GitHub Releases feed.
