# Contributing to Challenge Auto-Grader

Thank you for your interest in contributing. This project is an early release (v0.1), so feedback, bug reports and small fixes are especially welcome.

## Before you start

- **Behavior:** everyone taking part must follow the [Code of Conduct](CODE_OF_CONDUCT.md).

- **Security problems:** do not open a public issue. Follow [SECURITY.md](SECURITY.md).
- **Larger changes:** open an issue first so we can agree on the approach before you spend time on it.
- **Questions:** open a discussion or an issue.

## Reporting a bug

Please include:

- what you expected and what happened instead
- steps to reproduce
- your Node.js version, operating system and Docker version
- relevant logs, with any secrets removed

## Setting up your environment

Follow the Quickstart in the [README](README.md). You need Node.js (see `.nvmrc`) and Docker with Compose v2.

## Making a change

1. Fork the repository and create a branch from `main`, for example `fix/webhook-retry` or `docs/typo`.
2. Make your change. Keep it focused on one thing.
3. Add or update tests for any behavior you change.
4. Run the checks locally:

```bash
npm run lint
npm run format:check
npm run typecheck
npm run build
npm test
```

`npm test` needs PostgreSQL and Redis running. See "Testing & Verification" in the README for the test database settings.

If you change anything in the sandbox, also run the adversarial suite described in the README.

5. Commit with a clear message in this style: `fix: handle duplicate webhook deliveries`. Common prefixes are `feat`, `fix`, `docs`, `test`, `refactor` and `chore`.
6. Open a pull request against `main`. Explain what changed and why, and link the related issue.

## Pull request checklist

- [ ] The change does one thing and the description explains why.
- [ ] Tests were added or updated.
- [ ] Lint, format, typecheck, build and tests pass.
- [ ] Documentation is updated if behavior changed.
- [ ] No secrets, real candidate data or personal information are included. Use fake values in tests.

## Security-sensitive areas

Changes to the sandbox, webhook handling, authentication, or anything that runs submitted code get extra review. Explain the security impact of your change in the pull request.

## Adding a new challenge type

See "Adding a New Challenge Type" in the [README](README.md).

## License

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE).
