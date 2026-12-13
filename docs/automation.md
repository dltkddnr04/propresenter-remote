# Automated verification and releases

CI runs on Linux and macOS using standard GitHub-hosted runners. Linux verifies the vendored contract, TypeScript, Vitest, Vite build and Go. macOS runs Go tests/vet, builds and signs a Universal 2 application, verifies both architectures, and uploads a ZIP and SHA-256 manifest. A stable numeric version tag (vMAJOR.MINOR.PATCH) on a commit reachable from main publishes the ZIP after both jobs pass. Builds are ad-hoc signed, not notarized.

Cloudflare's existing Git integration remains the production deployment owner until a verified migration is arranged. Do not enable two competing deployment owners. Require the verify and macos jobs in main branch rules before relying on CI as a merge gate. No workflow accesses the physical ProPresenter or runs live-output E2E.

The current PR is an initial hardening tranche, not a claim that all audit findings or physical device behavior have been resolved. In particular the ProPresenter API lacks atomic compare-and-trigger and stable arrangement identity in some responses; an authenticated remote frontend remains trusted. 
