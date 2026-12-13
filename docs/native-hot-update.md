# Native hot updates

The controller process owns AppKit, the public HTTP listener, the pairing token and the configuration. Each backend process receives its configuration via an anonymous pipe and listens only on a private Unix-domain socket. The supervisor starts and probes a candidate, then swaps routing only when no public HTTP request is active. New requests use the new backend; the old process is retired. If the candidate exits, the supervisor returns to its bundled handler at an idle boundary. Offline asset paths from previous generations remain available for the lifetime of the controller.

## Trust and release setup

An existing v0.2.2 installation needs one ordinary installation of the new controller. A running executable cannot replace its own loaded machine code. Subsequent compatible backend updates do not require an app restart, port rebinding, browser reload, re-pairing, or a user confirmation prompt. The small supervisor and AppKit menu are not themselves hot-reloaded. Changes to the supervisor require a new installation or normal relaunch of a new bundle.

Generate and securely retain an Ed25519 publisher key using your preferred offline key-management procedure. Configure the repository variable `PP_UPDATE_PUBLIC_KEY` with the base64-encoded 32-byte raw public key, and the Actions secret `PP_UPDATE_PRIVATE_KEY` with its PEM private key. Never commit the private key. The release workflow signs the exact byte sequence consisting of the tag, a newline and SHA256SUMS, and publishes SHA256SUMS.sig. The macOS build embeds the matching public key. If neither is configured, releases remain manual and the updater is disabled. If only one is configured, publication fails. An existing controller cannot trust a newly rotated signing key automatically.

The controller checks the fixed GitHub repository on startup and every 15 minutes, verifies the signature and SHA-256 before extraction, verifies bundle identity/version and macOS code integrity, and stages the candidate before switching. It persists a verified package in the user's cache for the next normal launch. Network failures and malformed or unsigned packages leave the active generation unchanged. Set PP_DISABLE_NATIVE_UPDATES=1 to disable automatic checks.

## Limits

- The swap boundary covers HTTP requests, not an atomic transaction at ProPresenter. A disconnected or timed-out device command may still execute. The existing uncertainty handling remains necessary.
- Updates defer when there is no idle boundary within the staging deadline; continuous traffic may postpone activation.
- The current supervisor's original bundled backend is the crash fallback. A failed cached candidate may be attempted again on a subsequent normal launch.
- Public port, pairing token and existing browser sessions remain stable during a successful backend swap. Old offline asset bundles are retained until the supervisor exits, consuming disk space per update.
- CI checks the router, archive validation, signatures, two packaged subprocess generations and the actual archive. Physical ProPresenter output behavior and long-duration multi-device operation still require a non-live test session.
