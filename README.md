# AMiracle.Monitoring SDKs

Client libraries that send an app's errors, traces, logs, metrics and privacy-first usage analytics to an AMiracle.Monitoring server. Personal data (emails, tokens, passwords, card numbers, credential-named fields) is scrubbed **before** anything leaves the process, the browser or the device, with the same rules on every platform.

| Package | Platform | Install |
|---|---|---|
| [`@a-miracle/monitoring`](sdks/js) | Node, Next.js, Express, edge runtimes, browsers, `<script>` tag | `npm install @a-miracle/monitoring` |
| [`AMiracle.Monitoring.AspNetCore`](sdks/dotnet/AMiracle.Monitoring.AspNetCore) | ASP.NET Core and .NET worker services | `dotnet add package AMiracle.Monitoring.AspNetCore` |
| [`AMiracle.Monitoring.Serilog`](sdks/dotnet/AMiracle.Monitoring.Serilog) | Serilog on top of the above | `dotnet add package AMiracle.Monitoring.Serilog` |
| [`amiracle_monitoring`](sdks/flutter/amiracle_monitoring) | Flutter (Android, iOS, desktop; web: errors and analytics) | `flutter pub add amiracle_monitoring` |

Underneath they use the official OpenTelemetry and Sentry SDKs; errors go to GlitchTip, telemetry to OpenObserve, analytics to Umami.

## Settings

An app gets its settings (endpoint, key, app name, environment, error DSN) when it is registered on the server. Each SDK's README lists them; with no key or endpoint an SDK sends nothing and the app keeps working.

## Licence

[Apache License 2.0](LICENSE). Copyright 2026 A Miracle. The licence grants no right to use the names or marks of A Miracle ([NOTICE](NOTICE)).

## Releases

Each SDK is versioned and released on its own, from a tag: `js-v<version>`, `dotnet-v<version>`, `flutter-v<version>`. See [SECURITY.md](SECURITY.md) for how releases are published and verified.
