# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Before you start

- **Bugs and ideas:** open an issue first for anything bigger than a small fix, so we can agree on the approach before you spend time on it.
- **Security problems:** don't open an issue. See [SECURITY.md](SECURITY.md).

## Contributor License Agreement

Before your first pull request can be merged, you'll be asked to sign the [Contributor License Agreement](CLA.md) (CLA). A bot asks on the pull request; signing takes a minute.

The CLA lets the project's author offer the code under other licences as well as the AGPL, which pays for a hosted version of Changelog Alert. You keep the copyright to your work, and your contribution stays available under the AGPL.

## Development

```bash
npm install
DEFAULT_TENANT_SLUG=dev npm run dev   # http://localhost:4000/dev/
npm test                              # build, type-check, all test suites
```

The README's [Development](README.md#development) section maps the code.

## Pull requests

- Keep each pull request to one change, with tests for it. `npm test` must pass.
- Follow the security rules in the README's [Security model](README.md#security-model): templates escape everything, there's no inline script or style, and no tenant can reach another's data.
- Write text people will see in plain, short English, and update the docs that describe what you changed.
- Server code is licensed under the AGPL-3.0-or-later, and the widget (`widget/`) under the MIT licence. Your contribution is licensed the same way.
