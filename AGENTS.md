# Working on wgfront

> **Public repository.** Code, commits, issues and PRs here are public: keep
> secrets, credentials, private IPs or paths, and personal context out of them.

A simple, nerdy, static site that generates WireGuard config files entirely in
the browser (Astro, vanilla TypeScript, Web Crypto X25519, fflate). Features,
stack and usage: [README.md](README.md); the structure JSON format:
`docs/structure-format.md`. Older research and scripts in `docs/` are references
only.

## Checks and delivery

```sh
npm test           # Vitest unit tests (src/lib)
npm run check      # Astro / TypeScript checks
npm run build      # static build to dist/
npm run test:e2e   # Playwright on the built site (UI changes)
npm run test:configs # generated files on real interfaces, in one container (ENGINE=docker works too)
npm run test:rotate  # tools/rotate in Podman containers (changes there or in the config output)
```

`tools/rotate/` is an opt-in tool that changes live WireGuard hosts. Test it only
through `npm run test:rotate`, never against a real interface. `wg-rotate-apply`
runs on macOS too: bash 3.2, BSD tools, and `shellcheck` clean.

A full run starts 44 containers: use `-t` for the scenario you are working on,
run the rest once at the end, and let CI repeat it. Keep the lab in memory and
out of the journal; on disk it wrote tens of gigabytes per hour (#14).

A push to `main` deploys the live site through `.github/workflows/deploy.yml`
(tests and build first), so run the checks before it lands there. Push directly
or through a PR you merge yourself, your call; no review gate. Conventional
commits; merge PRs with `gh pr merge --squash --delete-branch`. Never force-push
`main`.

## Agent skills

- Issue tracker: GitHub Issues for `luizomf/wgfront` through `gh`. See
  `docs/agents/issue-tracker.md`.
- Triage labels: the existing category labels and configured state mappings. See
  `docs/agents/triage-labels.md`.
- Domain docs: single-context repository. See `docs/agents/domain.md`.
