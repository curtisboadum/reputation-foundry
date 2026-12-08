# Security

## Reporting

Report suspected vulnerabilities privately through **GitHub Security Advisories** on this
repository. Do not open a public issue containing credentials, customer data, private
feedback, review text or an exploitable proof of concept.

Include the affected route or module, the preconditions, the observed and expected
behaviour, and a minimal reproduction. Please allow a reasonable window for a fix before
public disclosure.

## Scope

This repository is a reference implementation, not a hosted service. The public snapshot
contains source code, synthetic tests, public-evidence discovery artifacts and
documentation. It does not contain a production database, credentials, customer records,
review content or private feedback.

The deployed operator is responsible for TLS, host hardening, disk encryption, backup
encryption and provider account security. The application's controls, verified tests and
residual risk are documented in [docs/security.md](docs/security.md).

## Live providers

Google Business Profile, Twilio, Resend, Meta WhatsApp, Stripe and the optional LLM
endpoint require external credentials or approval. Live webhooks must fail closed when a
secret is missing. Do not test a vulnerability against a live provider or a third party.

## Dependencies

Two runtime dependencies: `libphonenumber-js` and `qrcode`. CI runs
`npm audit --omit=dev`. Review advisories before deploying and upgrade as a tested change,
not as an automatic merge.
