# Project Guidelines

- Use Node.js 22.16 or later, ES modules, semicolons, and `npm test`.
- Start the loopback-only service from `server.js`. Keep the payment contract in `docs/API.md` and add test cases for changes to money state.
- Keep operator actions in `scripts/operator.js`. Use the mock driver and synthetic identifiers for local testing.
- Keep credentials and generated state out of Git. Put all secret material and identifying bank responses outside logs and HTTP responses.
