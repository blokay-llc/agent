# Contributing

Thanks for helping. This code runs on customer servers next to their databases, so the bar is high:

- Open an issue before a large change.
- All changes go through a pull request reviewed by a maintainer (CODEOWNERS). CI must pass:
  - type check;
  - tests;
  - shellcheck;
  - `pnpm audit`;
  - CodeQL.
- Add tests for behavior changes, especially:
  - rules (`allow.*`, `mask`, `limits`);
  - signature checks;
  - reconnection.
- Before adding a dependency, consider that every dependency ships to customer servers. Prefer the standard library.
- Never log passwords, connection strings with passwords, or query results.
- Security issues: see [SECURITY.md](SECURITY.md). Do not open public issues for them.

```sh
pnpm install
pnpm typecheck && pnpm test
```

Releases: bump `version` in `package.json`, merge, then push the tag `vX.Y.Z`. The release workflow builds, attests and
publishes the release.
