# Releasing whim

Releases are built, signed and published by the **Release** workflow for a version tag that already exists. The
updater inside whim reads the published GitHub Release.

## Publish a version

In the Copilot CLI, ask it to "create a release". The
[`create-release` skill](.github/skills/create-release/SKILL.md) bumps the version, tags it, runs the workflow and writes
the release notes.

By hand:

```bash
npm version 0.1.0 --no-git-tag-version
git commit -am "v0.1.0"
git tag v0.1.0
git push origin master v0.1.0
gh workflow run release.yml --field tag=v0.1.0
```

The workflow leaves a **draft** release without notes. When every job has passed, add notes and publish it:

```bash
node .github/skills/create-release/scripts/generate-notes.js --from v0.0.20 --to v0.1.0 > /tmp/notes.md
gh release edit v0.1.0 --notes-file /tmp/notes.md --latest --draft=false
```

### What the workflow does

1. **Checks** that the tag matches the version in `package.json` and that every secret is present. Later jobs build that
   exact commit.
2. **Tests an unsigned macOS package**: it starts, stores data, loads Copilot and contains everything it needs.
3. **Builds, signs and uploads** macOS (`.dmg`, `.zip`) and Windows (`.exe`) in parallel.
4. **Tests the signed app**, because signing changes what the operating system lets it load.
5. **Marks the oldest macOS** that can run it, so older Macs keep the version they have. When Electron drops another
   macOS version, change it in `release.yml` and `minimumSystemVersion` in `package.json`.

> [!WARNING]
> Never change `productName` (`whim`) or `appId` (`com.patniko.whim`). On macOS an update replaces the app in place, so a
> new name silently stops updates for everyone who already has whim.

## Check a build locally

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false npm run build:mac   # unsigned app in build/mac-arm64/
npm run smoke:package -- --platform mac
```

On Windows, use `npm run build:win` and `--platform win`, or `npm run build:installer:win:unsigned` for an installer.

Without `CSC_IDENTITY_AUTO_DISCOVERY=false`, macOS builds are signed with any Developer ID certificate in your keychain.
`npm run build:mac` never notarizes. `npm run build:installer:mac` does when these are set:

```bash
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # account.apple.com → Sign-In and Security
export APPLE_TEAM_ID="YFVZ335843"
```

Signed Windows builds need `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`.

## Check that updates work

Install the previous release, publish the new one, then use **Settings → General → Updates → Check now**. The update
downloads in the background, and **Restart now** installs it.

**Open update log** shows every check, download and error. Updates run only in an installed, signed app.

## Signing

Secrets live in **Settings → Secrets and variables → Actions**.

| Secret | Used for |
|---|---|
| `MACOS_CERTIFICATE` | Developer ID certificate and private key, as a base64 `.p12` |
| `MACOS_CERTIFICATE_PWD` | Password of that `.p12` |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Notarization |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | Windows signing |

If notarization fails with *"A required agreement is missing or has expired"*, sign in to
[Apple Developer](https://developer.apple.com/account) as the account holder and accept the pending agreement.

The bundled Copilot CLI keeps GitHub's own signature (`signIgnore` in `package.json`). Signing it again stops it from
loading its native add-on.

### Export the macOS certificate

In Keychain Access, open **Developer ID Application: Patrick Nikoletich**, select both the certificate and its private key,
and export them as a `.p12`. If that format isn't offered, the private key isn't selected. Then:

```bash
base64 -i certificate.p12 | tr -d '\n' | pbcopy   # paste into MACOS_CERTIFICATE
```

### Azure Artifact Signing

| Resource | Value |
|---|---|
| Signing account | `whim`, West US 2, `https://wus2.codesigning.azure.net/` |
| Certificate profile | `nurturewhim`, public trust, `CN=Patrick Nikoletich` |
| App registration | `whim`, with the **Artifact Signing Certificate Profile Signer** role on the account |

- `publisherName` in `package.json` must match the certificate's `CN` exactly.
- `AZURE_CLIENT_ID` is the application ID, not the object ID.
- `AZURE_CLIENT_SECRET` is the secret's **value**, shown once when you create it, not its ID. To rotate it, create a new
  one, update the GitHub secret, then delete the old one.
