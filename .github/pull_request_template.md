## Summary

<!-- One independently testable and reversible change. Link the issue: Closes #123 -->

## Verification

- [ ] `server/`: `bun run typecheck && bun run lint -- --error-on-warnings && bun run test`
- [ ] `client/`: `bun run check --fail-on-warnings && bun run test && bun run build`
- [ ] Performance change: same input before/after, work count, latency and regression test
- [ ] UI change: checked on desktop and mobile widths
- [ ] Affected developer documents updated (`docs/`, READMEs, built-in skills), or none affected

## Notes

- [ ] Breaking change (config, API, protocol, data). Describe the migration:
- [ ] PR title follows `type(scope): subject` (feat, fix, refactor, perf, test, docs, chore, ci)
