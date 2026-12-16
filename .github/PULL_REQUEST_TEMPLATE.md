## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] `feat`: New feature
- [ ] `fix`: Bug fix
- [ ] `security` / `hardening`: Security, concurrency, or data-integrity improvement
- [ ] `ui`: Dashboard UI/UX improvement
- [ ] `docs` / `chore`: Documentation, build, or maintenance update

## Verification Checklist

- [ ] `pnpm check` passes (syntax & environment guards)
- [ ] `pnpm lint` passes with 0 warnings
- [ ] `pnpm -C dashboard typecheck` passes
- [ ] `pnpm build:ui` succeeds cleanly
- [ ] `pnpm test` passes (new regression tests added where applicable)
- [ ] No secrets, `.env`, or unrequested local artifacts included in diff
