// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 KMI Music, Inc.
// Release artifact filenames, expanded from the same artifactName templates
// electron-builder uses, so the build, the channel files and the upload cannot
// drift apart.
//
// Names must not contain spaces. GitHub rewrites a space in an asset name to a
// dot, so the asset stops matching the url in latest.yml and electron-updater
// 404s. v1.2.0 shipped with exactly that mismatch on the Windows channel.

const packageJson = require("./package.json");

function slug(value) {
    return String(value).trim().replace(/\s+/g, "-");
}

function template(target) {
    const configured = packageJson.build?.[target]?.artifactName;
    if (!configured) {
        throw new Error(
            `build.${target}.artifactName is not set in package.json. Set a hyphenated template so the uploaded asset name matches the update channel.`
        );
    }
    return configured;
}

function expand(tpl, values) {
    return tpl.replace(/\$\{(\w+)\}/g, (macro, key) => {
        if (!(key in values)) {
            throw new Error(`Unsupported macro ${macro} in artifactName template "${tpl}"`);
        }
        return values[key];
    });
}

// Throws rather than warns: a spaced name is a broken updater, not a cosmetic issue.
function assertUploadable(name) {
    if (/\s/.test(name)) {
        throw new Error(
            `Artifact name "${name}" contains a space. GitHub replaces spaces with dots in release asset names, which breaks the auto-updater. Use hyphens in the artifactName template.`
        );
    }
    return name;
}

function artifactName(target, { ext, arch }) {
    const name = expand(template(target), {
        productName: slug(packageJson.build?.productName || packageJson.productName || "App"),
        name: slug(packageJson.name),
        version: packageJson.version,
        arch,
        ext,
    });
    return assertUploadable(name);
}

const winInstaller = () => artifactName("nsis", { ext: "exe" });
const macDmg = () => artifactName("dmg", { ext: "dmg", arch: "universal" });

module.exports = { artifactName, assertUploadable, macDmg, slug, winInstaller };
