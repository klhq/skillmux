# Releasing

Release Please creates releases after `main` is green. When its release PR is
merged, the same workflow creates the matching version tag and runs the
publishing jobs directly. The pipeline does not rely on a second workflow being
triggered by a tag created with `GITHUB_TOKEN`, and production environment
secrets do not cross a reusable-workflow boundary.

## Prepare

1. Merge changes to `main` using Conventional Commit titles.
2. Review the Release Please PR, including its version and changelog.
3. If the release changes retrieval or indexing, run the ranking evaluation
   before merging. Score your own case file with the last release and with
   `main`, using the same vault and configuration:

   ```sh
   skillmux eval --cases <cases.json> --json > before.json    # last release
   bun run src/cli.ts eval --cases <cases.json> --baseline before.json
   ```

   Read the changed ranks and the per-split metrics. The command does not fail
   on a regression, so the decision is yours. Case files built from audit
   exports hold raw user queries and stay out of the repository.
4. Confirm CI passes, then merge the Release Please PR.

## Publish automatically

After the Release Please PR merges, the same workflow run creates the tag and
GitHub Release, then publishes with the exact tag and commit SHA returned by
Release Please. The package version, tag, and commit must all match before
publishing begins.

There is intentionally no tag-push entry point. GitHub does not start a second
workflow for a tag created with the default `GITHUB_TOKEN`; publishing in the
Release Please workflow avoids that event-suppression edge case without adding
a PAT or GitHub App token.

## Exceptional recovery

Use the manual `workflow_dispatch` entry point only to backfill an existing
Release Please tag. The workflow verifies that the tag is clean SemVer,
resolves to the checked-out commit, is reachable from `main`, and still matches
`package.json`. It also requires a matching existing GitHub Release. Manual
backfills never publish npm, so a container or binary recovery cannot
accidentally republish an existing npm version.

The release workflow publishes:

- `@klhapp/skillmux-<platform>-<arch>` for each of the five supported
  platforms, published before the root package
- `@klhapp/skillmux` to the public npm registry
- `@klhq/skillmux` to GitHub Packages, linked to this repository
- `skillmux-linux-amd64`
- `skillmux-linux-arm64`
- `skillmux-darwin-arm64`
- `skillmux-darwin-x64`
- `skillmux-win32-x64.exe`
- SHA-256 digests for the binaries in the GitHub Release asset metadata
- GitHub build provenance attestations when the repository is public
- Skillmux server full image to GHCR and Docker Hub: `:<version>`, `:<major>.<minor>`,
  and `:latest`; this variant includes GTE-small
- Skillmux server slim image to GHCR and Docker Hub: `:<version>-slim`,
  `:<major>.<minor>-slim`, and `:latest-slim`; this variant contains no model
  files and uses remote embeddings or lexical fallback
- Multi-architecture `linux/amd64` and `linux/arm64` images with SBOM and
  provenance

GHCR is the canonical container build. After both GHCR variants are published,
Docker Hub copies those exact multi-architecture images under its matching
tags. A Docker Hub authentication or availability failure therefore cannot
prevent GHCR from publishing.

Each Docker tag is a multi-architecture manifest. Users run the same tag on
AMD64 and ARM64; Docker automatically pulls the matching image.

The two variants are separate multi-architecture manifests rather than
architecture-suffixed public tags. Docker selects the correct AMD64 or ARM64
image for the host automatically. Pin `:<version>` or `:<version>-slim` for
reproducible deployments; use the floating `latest` tags only when automatic
upgrades are intentional.

Container images are published to:

- `ghcr.io/klhq/skillmux`
- `${DOCKERHUB_USERNAME}/skillmux` on Docker Hub

The `production-release` GitHub environment provides the
`DOCKERHUB_USERNAME` variable and `DOCKERHUB_TOKEN` secret. The npmjs job also
uses this environment as its Trusted Publisher identity; configure npm with
workflow `release-please.yml` and environment `production-release`. No
long-lived npm token is required.

The `npm-platform` job publishes the five platform packages under the same
identity, so each of those package names needs its own Trusted Publisher entry
with the same workflow and environment. Configure all five before the first
release that includes them. A package name npm has never seen may need one
manual publish before its Trusted Publisher can be configured; if so, publish
that first version by hand and let the workflow take over from the next
release. Order matters at publish time as well as at install time: the root
package pins the platform packages exactly, so publishing it first would leave
every install resolving a version that does not exist yet.

Those pins are not in the committed `package.json`. The root package depends on
artifacts this repository builds, so declaring them in the working tree makes
the dependency graph circular: `bun install` would fetch the previous release's
compiled binary, about 100MB of it, to build the next one. It also broke
`bun install --frozen-lockfile`, because Release Please bumped the pins through
its `extra-files` updater, which edits the manifest without re-running the
package manager, leaving the lockfile stale after every release. Both publish
jobs therefore run `bun run pin:platform-packages` immediately before
`npm publish`, writing all five entries at the manifest's own version. A test
asserts that step runs before the publish in both jobs, because publishing
without it ships a launcher with no executable behind it.

The GitHub Packages job uses the workflow's
scoped `GITHUB_TOKEN` and changes only its runner-local package name to
`@klhq/skillmux`; the source package remains `@klhapp/skillmux` for npmjs.

GitHub initially creates npm packages with private visibility. After the first
release, open the `@klhq/skillmux` package settings and make it public if it
should be visible outside the organization.
Private repositories still publish BuildKit SBOM/provenance with container
images, but GitHub artifact attestations are skipped because GitHub does not
support them for user-owned private repositories.

Verify a downloaded binary with its published SHA-256 digest, or use GitHub
CLI build-provenance attestation. Keep the release tag pinned:

```bash
version=v1.20.4
gh release download "$version" --repo klhq/skillmux --pattern skillmux-linux-amd64
gh attestation verify skillmux-linux-amd64 --repo klhq/skillmux
./skillmux-linux-amd64 config show
```

Verify the container with a read-only vault mount:

```bash
docker run --rm \
  -v ~/skills:/vault:ro \
  -p 3000:3000 \
  ghcr.io/klhq/skillmux:latest

curl --fail http://127.0.0.1:3000/health/ready
```

The image reads this vault checkout for retrieval; it does not manage host
agent directories. Git and the deployment process own replication and
freshness across vault checkouts.
