# Contributing

## Development

Requires Node.js 22.14 or later.

1. `npm ci`
2. `npm run verify` runs the linter, the formatting check and the tests. `npm run prettier-write` fixes the formatting.

## Releasing

1. Open a pull request that adds the version with its date and changes to the [CHANGELOG.md](./CHANGELOG.md) and bumps the version with `npm version X.Y.Z --no-git-tag-version`.
2. After the merge, tag the commit on `main` and push the tag:
   ```bash
   git tag -a vX.Y.Z -m vX.Y.Z
   git push origin vX.Y.Z
   ```
3. Wait for the [Release workflow](https://github.com/steadybit/failure-lambda/actions/workflows/release.yml). It only stages the version on npm; users can't install it yet.
4. Approve the version as a maintainer of the npm package, with 2FA: on npmjs.com in your account settings under **Staged Packages**, or with `npm stage approve <stage-id>` (npm 11.15 or later). The workflow log shows the stage id.
5. Check that `npm view @steadybit/failure-lambda version` shows the new version.

The workflow logs in to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token to store. The trusted publisher on npmjs.com is bound to the file name `release.yml` and may only stage versions, not publish them directly.
