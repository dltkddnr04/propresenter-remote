# Automated verification and releases

CI runs on Linux and macOS using standard GitHub-hosted runners. Linux verifies the vendored contract, TypeScript, Vitest, Vite build and Go. macOS runs Go tests/vet, builds and signs a Universal 2 application, verifies both architectures, and uploads a ZIP and SHA-256 manifest. A stable numeric version tag (vMAJOR.MINOR.PATCH) on a commit reachable from main publishes the ZIP after both jobs pass. Builds are ad-hoc signed, not notarized.

Cloudflare's existing Git integration remains the production deployment owner until a verified migration is arranged. Do not enable two competing deployment owners. Require the verify and macos jobs in main branch rules before relying on CI as a merge gate. No workflow accesses the physical ProPresenter or runs live-output E2E.

The current PR is an initial hardening tranche, not a claim that all audit findings or physical device behavior have been resolved. In particular the ProPresenter API lacks atomic compare-and-trigger and stable arrangement identity in some responses; an authenticated remote frontend remains trusted. 

To migrate production to the Actions deploy job, configure the production environment with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets, verify the environment policy and turn off the old Worker Git deployment only during a controlled cutover. Set repository variable `PP_ACTIONS_DEPLOY=1` only when ready. The deploy job consumes the verified web artifact and checks main HEAD before deployment. It is disabled by default.

`npm run e2e:hermetic` runs a real Chromium against the built UI and an in-process localhost mock. The mock is not a physical ProPresenter, and its control endpoints exist only in the test server. CI also reports high-severity npm advisories in a separate Security workflow and checks official API drift on a schedule; no automated vendor overwrite is pushed.
