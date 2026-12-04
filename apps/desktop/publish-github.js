#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 KMI Music, Inc.
// Publish already-built, TESTED release artifacts to a GitHub Release.
//
// This intentionally uploads the artifacts produced by the local test build
// (package-win / package-mac-dist) rather than letting electron-builder publish
// at build time. On macOS the DMG is signed, notarized and stapled *after*
// electron-builder runs (see release-mac.js), so only the finished artifacts in
// release/ are the ones you actually tested — this uploads exactly those.
//
// Workflow:
//   1. Build + test locally:   npm run package-mac-dist   (or package-win on Windows)
//   2. Install/run the .dmg / .exe and confirm it works.
//   3. Publish the tested files: npm run publish-github-mac   (or -win)
//
// Requires the `gh` CLI, authenticated with write access to the target repo.

const path = require("path");
// .env lives at the monorepo root, not here — see release-mac.js for why this
// can't use dotenv's cwd-relative default.
require("dotenv").config({ path: path.resolve(__dirname, "..", "..", ".env"), quiet: true });

const fs = require("fs");
const { execFileSync } = require("child_process");
const yaml = require("js-yaml");
const packageJson = require("./package.json");
const { macDmg, winInstaller } = require("./artifact-names");

const argv = process.argv.slice(2);
const flags = new Set(argv);

if (flags.has("--help")) {
    console.log(`Usage: node publish-github.js --platform <mac|win> [--draft] [--tag <tag>] [--notes-file <path>]

Uploads the tested artifacts from the release/ directory to a GitHub Release.
  --platform     mac | win (required)
  --draft        create the release as a draft (not visible until you publish it)
  --tag          release tag (default: v<version> from package.json)
  --notes-file   markdown file to use as the release notes (default: --generate-notes)`);
    process.exit(0);
}

function argValue(name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
}

const platform = argValue("--platform");
if (!["mac", "win"].includes(platform)) {
    console.error("A supported --platform value is required: mac or win.");
    process.exit(1);
}

const version = packageJson.version;
const productName = packageJson.build?.productName || packageJson.productName || "App";
const releaseDir = path.resolve(packageJson.build?.directories?.output || "release");
const tag = argValue("--tag") || `v${version}`;
const draft = flags.has("--draft");
const notesFile = argValue("--notes-file");

function resolveRepo() {
    const publish = packageJson.build?.publish;
    const entries = Array.isArray(publish) ? publish : publish ? [publish] : [];
    const github = entries.find((entry) => entry && entry.provider === "github");
    if (!github || !github.owner || !github.repo) {
        throw new Error("build.publish is not configured with a github provider (owner/repo).");
    }
    return `${github.owner}/${github.repo}`;
}

// Names come from the same artifactName templates electron-builder builds with.
const installerName = platform === "mac" ? macDmg() : winInstaller();
const channelName = platform === "mac" ? "latest-mac.yml" : "latest.yml";

const artifactNames = [installerName, `${installerName}.blockmap`, channelName];
const artifactPaths = artifactNames.map((name) => path.join(releaseDir, name));
const missing = artifactPaths.filter((p) => !fs.existsSync(p));

if (missing.length > 0) {
    console.error(
        `Missing ${platform} release artifacts (build and test them first):\n${missing.join("\n")}`,
    );
    process.exit(1);
}

// The updater asks for the exact url the channel file names, so a mismatch is a
// silent 404 for every user. v1.2.0 shipped that way on Windows.
function verifyChannel() {
    const channel = yaml.load(fs.readFileSync(path.join(releaseDir, channelName), "utf8"));
    const files = Array.isArray(channel.files) ? channel.files.filter(Boolean) : [];
    const declared = [channel.path, ...files.map((file) => file.url)].filter(Boolean);
    const problems = [];

    if (channel.version !== version) {
        problems.push(`${channelName} is for version ${channel.version}, not ${version}`);
    }
    if (declared.length === 0) {
        problems.push(`${channelName} names no installer to download`);
    }
    for (const name of new Set(declared.filter((name) => name !== installerName))) {
        problems.push(`${channelName} points at "${name}" but the asset uploaded is "${installerName}"`);
    }

    const actualSize = fs.statSync(path.join(releaseDir, installerName)).size;
    const declaredSize = files.find((file) => file.url === installerName)?.size;
    if (declaredSize !== undefined && declaredSize !== actualSize) {
        problems.push(`${channelName} records size ${declaredSize} but ${installerName} is ${actualSize} bytes`);
    }

    if (problems.length > 0) {
        console.error(`Update channel does not match the artifacts:\n${problems.map((p) => `  ${p}`).join("\n")}`);
        process.exit(1);
    }
    console.log(`>> ${channelName} agrees with ${installerName} (${actualSize} bytes)`);
}

verifyChannel();

function gh(args, options = {}) {
    console.log(`>> gh ${args.join(" ")}`);
    return execFileSync("gh", args, { stdio: "inherit", ...options });
}

const repo = resolveRepo();

let releaseExists = true;
try {
    execFileSync("gh", ["release", "view", tag, "-R", repo], { stdio: "ignore" });
} catch (error) {
    releaseExists = false;
}

if (!releaseExists) {
    const createArgs = ["release", "create", tag, "-R", repo, "--title", `${productName} ${version}`];
    if (draft) {
        createArgs.push("--draft");
    }
    if (notesFile) {
        createArgs.push("--notes-file", notesFile);
    } else {
        createArgs.push("--generate-notes");
    }
    gh(createArgs);
} else {
    console.log(`>> release ${tag} already exists on ${repo}; uploading/replacing ${platform} assets`);
}

// --clobber so re-running for the same platform replaces assets instead of failing.
gh(["release", "upload", tag, ...artifactPaths, "-R", repo, "--clobber"]);

console.log(
    `\nPublished ${platform} artifacts to ${repo} release ${tag}${draft ? " (draft)" : ""}:`,
);
artifactNames.forEach((name) => console.log(`  ${name}`));
