# Windows update distribution setup

## Current preparation

- Source repository: `CodewithHassan1/Gravitron-IDE` (must be private before enabling this workflow).
- Public binary repository: `CodewithHassan1/Gravitron-IDE-Releases` (not created by this change).
- Candidate version: `1.0.1`, intended to update installed `1.0.0` clients.
- Provider: electron-builder GitHub provider, stable channel (`latest.yml`), HTTPS release asset URLs.
- The packaged app ignores `GRAVITRON_UPDATE_FEED_URL`; that variable is retained only for unpackaged development testing.
- Artifact name is fixed to `Gravitron-IDE-Setup-1.0.1.exe` so electron-builder metadata and uploaded asset use the same name.
- The installer is currently unsigned. Do not describe it as Authenticode signed; configure a trusted signing certificate in protected CI secrets before a signed production release.

## Required GitHub setup (review before execution)

1. Change `CodewithHassan1/Gravitron-IDE` to **Private** and confirm the intended collaborators still have access. GitHub API inspection during preparation reported it as public, which conflicts with the required source privacy. No visibility change was made.
2. Create `CodewithHassan1/Gravitron-IDE-Releases` as a **Public** repository. Initialize its default branch with a short distribution-only `README.md` (the GitHub release/tag needs a branch target); do not add a source checkout, template, or development files. Keep its contents limited to that notice and generated release assets/updater metadata. GitHub may additionally provide automatic source archives for its own repository history; those archives must contain only the same distribution-only notice, never application source.
3. In the private source repository, create a GitHub Actions environment named `distribution-release` and require a human reviewer before jobs using it proceed.
4. Create a fine-grained publishing token scoped only to `CodewithHassan1/Gravitron-IDE-Releases`, with repository Contents read/write (and repository metadata read). Store it as the environment secret `RELEASES_REPO_TOKEN`. Never put it in repository files, build variables, app configuration, or installer resources.
5. Review this workflow and the generated installer before authorizing a release. The workflow is manual, only accepts `main`, requires the typed version `1.0.1`, and publishes only from the Windows build. The token is exposed only to the electron-builder publishing step.
6. After the repository setup and this source change are approved and available on `main`, run **Publish Windows release to public distribution repository** with `confirm_version=1.0.1`. Do not rerun a release for an existing version/tag; prepare a new patch version instead.

## Generated release contents

electron-builder's GitHub provider creates stable release metadata (`latest.yml`) and uploads the installer plus the installer blockmap when emitted by the configured NSIS target. `latest.yml` contains the exact artifact name, size, release version, and SHA-512 computed by electron-builder. Do not hand-edit or copy metadata from an earlier build. Review the published asset list and independently compare the published installer SHA-512 against `latest.yml` before announcing the release.

The target repository must not contain the source tree, `.env` files, credentials, certificates, databases, user data, test fixtures, or build source maps. The electron app package excludes `.map` files and environment files. The workflow does not publish the private repository's checkout as a GitHub Pages/site artifact.

## Acceptance still required after publishing

This preparation cannot verify anonymous access to a repository that does not yet exist. After approved publication, test from a clean Windows account or second PC with no GitHub login: fetch `latest.yml`, download the exact HTTPS installer URL, compare SHA-512, check for 1.0.1 from an installed 1.0.0 client, complete installation, then confirm 1.0.1 reports up-to-date. Also confirm the source repository remains private and no credential is present in `resources/app-update.yml` or the installer.

The present local 1.0.0 and 1.1.0 installers are unsigned, so Authenticode verification cannot currently be claimed. Preserve electron-updater's SHA-512 verification; do not disable installer signature checks as a substitute for signing.
