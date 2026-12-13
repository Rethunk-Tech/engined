# Contributing

## Setup

```bash
bun install
lefthook install
```

`lefthook` and `gitleaks` must be on `PATH`: the pre-commit hook runs
gitleaks, and the pre-push hook runs `bun install --frozen-lockfile && gate`.

## Workflow

1. Make a change under `src/` (or an `engines/<id>/` spec or Dockerfile).
2. Run [`gate`](https://github.com/Rethunk-Tech/rethunk-gate-cli) before
   committing; `gate --list` shows the steps. CI runs the same steps minus e2e.
3. Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, ...).
4. Open a PR against `main` using the PR template.

## Testing

Tiers and the no-mocks rule: [AGENTS.md](AGENTS.md#testing). `src/*.test.ts` runs
in `gate`, the pre-push hook and CI; `test/local/` needs real containers and never
runs in CI; `e2e/` is an opt-in Playwright smoke (`gate --e2e`).
