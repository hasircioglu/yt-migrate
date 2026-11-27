# Contributing to yt-migrate

Thanks for helping improve yt-migrate.

## Before you start

- For bugs and feature ideas, open an issue. For open-ended questions, start a discussion if the repository has discussions enabled; otherwise use an issue.
- Search existing issues before opening a new one.
- Keep reports reproducible: include the command you ran, Node.js and Chrome versions, and the error text. Redact cookies, account handles, emails, and video URLs.

## Ground rules

- **Zero runtime dependencies.** The CLI must keep working with Node.js built-ins alone. Do not add npm packages for HTTP, WebSocket, argument parsing, colors, or testing.
- **No personal data.** Never commit `session.json`, `*.session.json`, collected library files, screenshots with real account details, or logs containing cookies or tokens. Pull requests that include personal data are closed.
- **Small, focused changes.** One concern per pull request. Match the existing style and keep error messages in English.
- **Document behavior changes.** If a flag, output shape, or endpoint changes, update `README.md` in the same pull request.

## Checks

Run the project checks before opening a pull request:

```bash
npm run check
```

There is no separate build step. If you add or change a command, also run it against a test account you own; do not use other people's data.

## Security

Do not report session leaks, token handling bugs, or account-restriction bypasses in a public issue. Use GitHub's private vulnerability reporting for the repository instead, and include only redacted details.
