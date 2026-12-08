# Security

## Reporting a vulnerability

Please report it privately, not in a public issue: on this repository's **Security** tab, choose **Report a vulnerability**. You will get an answer within a few days.

Scrubbing gaps count: if personal data (an email, a token, a password, a card number) can get past an SDK's scrubbing, that is a vulnerability.

## How the SDKs are published

- Every package is published by this repository's own workflows (`.github/workflows/publish-*.yml`), from a version tag, after a manual approval. No long-lived registry token exists: each registry accepts a short-lived credential that only those workflows can obtain.
- npm versions carry a provenance statement: on npmjs.com, a version's page shows the commit and the workflow run that built it. A version without one did not come from here.

## What the keys in an app are

A **public** key (browser and mobile apps) ships inside the app and is not a secret: it can only write telemetry for its own app, a browser key works only from the app's own web origins, and each key has its own quota and rate limit. **Server** keys and error-tracking DSNs for servers belong in the server's environment, never in client code or in a repository.
