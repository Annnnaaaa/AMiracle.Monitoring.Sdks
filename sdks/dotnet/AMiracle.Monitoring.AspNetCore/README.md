# AMiracle.Monitoring.AspNetCore

One line sends an ASP.NET Core app's **traces, metrics and logs** to AMiracle.Monitoring (OpenTelemetry over OTLP/HTTP) and its **exceptions** to GlitchTip (the official Sentry SDK).

```csharp
var builder = WebApplication.CreateBuilder(args);
builder.AddAMiracleMonitoring();
```

It also works on any `IHostApplicationBuilder` (worker services), with one requirement: the package references ASP.NET Core, so a worker's container must use the `mcr.microsoft.com/dotnet/aspnet` image, not `runtime`. Calling it twice is harmless; the second call does nothing.

## Configuration

The values come from the file the AMiracle.Monitoring server produces when the app is registered (`<app>.<env>.env`). Put them in the app's environment:

| Environment variable | Option | Default |
|---|---|---|
| `AMIRACLE_INGEST_ENDPOINT` | `IngestEndpoint` | none: nothing is exported |
| `AMIRACLE_INGEST_KEY` | `IngestKey` | none |
| `AMIRACLE_APP` | `App` | host application name, kebab-cased |
| `AMIRACLE_ENV` | `Env` | host environment, lowercased |
| `AMIRACLE_RELEASE` | `Release` | entry assembly's informational version (set it to the image's git SHA) |
| `SENTRY_DSN` | `SentryDsn` | none: exceptions are not reported |
| `AMIRACLE_TRACE_SAMPLE_RATIO` | `TraceSampleRatio` | `1` (every trace) |
| `AMIRACLE_ENABLED` | `Enabled` | `true`; `false` turns everything off, Sentry included |
| — | `ExportLogs` | `true`; set `false` when Serilog exports logs (below) |
| — | `ExportTimeout` | 2 s (100 ms to 30 s) |
| — | `ConfigureSentry` | hook for further Sentry settings, in web apps and workers alike |

**Precedence:** environment variables, then the `AMiracleMonitoring` configuration section, then code. The most specific wins:

```csharp
builder.AddAMiracleMonitoring(o => o.TraceSampleRatio = 0.25);
```

The ingest key is **never logged**. At startup the package writes one Information line, saying what it exports, where, and whether exceptions are reported.

**A bad setting never stops the app.** A malformed DSN, endpoint, ratio or switch is reported as one **Warning** naming the setting (never the key), and that part is switched off or falls back to its default. The app always starts.

**No key means nothing is exported**, except to a **local** endpoint (localhost or another loopback address: the Aspire dashboard, below). If the key is missing but a non-local endpoint is set, as when a secret fails to mount, nothing is sent and a Warning says so.

## What it sends

- **Traces:**
  - ASP.NET Core, `HttpClient`, and every PostgreSQL call through Npgsql, EF Core over PostgreSQL included (Npgsql emits these itself, so it is not a dependency). EF Core's own query-level spans will follow when its OpenTelemetry instrumentation leaves prerelease; a stable package cannot depend on a prerelease one;
  - **parent-based** sampling at `TraceSampleRatio`: a request continues its caller's decision.
- **Metrics:** ASP.NET Core, `HttpClient`, the .NET runtime, and Npgsql.
- **Logs:**
  - every `ILogger` record, with its message template and properties as attributes, and its trace and span IDs;
  - from Serilog, through the add-on below.
- **Exceptions:**
  - unhandled exceptions (and `LogError(ex, ...)`) go to GlitchTip, with `release` and `environment`;
  - the OpenTelemetry trace ID is the event's trace context and a searchable tag, `otel.trace_id`, so an issue links to its trace in OpenObserve;
  - Sentry adds no tracing headers of its own to outgoing calls; OpenTelemetry's `traceparent` is the only one.
- **What GlitchTip never receives:** exceptions go to GlitchTip directly, not through the Collector's personal-data rules, so the package applies the same rules before anything leaves the app:
  - request headers are kept only from a safe list. No `Authorization`, `Cookie` or `X-Forwarded-For`, so no client IP.
  - in the URL (decoded), query string, kept header values, messages, exception messages, `Exception.Data`, log breadcrumbs and tags, emails, bearer tokens, JWTs, card numbers, ingest keys and `name=value` pairs with a credential-like name are masked; credential-named tags and `Exception.Data` keys are dropped.
  - a credential-named log placeholder (`{Password}`, `{ApiKey}`, `{AccessToken}`…) is masked by position in the message and in breadcrumbs, whatever the value's type.
  - a home directory in a stack frame's path is shortened to `~`.
  - no user, cookies or request bodies (`SendDefaultPii` off), and the app name instead of the host name.
- **Identity:**
  - every signal carries `app`, `env`, `release` and `deployment.environment.name`;
  - the ingest gate overwrites `app` and `env` from the key, so a misconfigured app cannot pose as another;
  - `service.name` defaults to the app, but it is yours to set (`OTEL_SERVICE_NAME`), and it is **not** identity.

### Sampling: read this before lowering it

The platform does **no tail sampling** (ADR 0001). Below `1`, errored and slow requests are dropped as often as healthy ones. Their exceptions still reach GlitchTip, with the trace ID, and their logs are kept. Only the span tree is missing. Keep `1` unless volume forces you down.

## Telemetry never harms the app

- **Exporters** run in the background with bounded queues: when a queue is full, new data is dropped, and memory never grows with an outage.
- **Timeouts are short.** At shutdown the three signals flush one after another (up to `ExportTimeout` each) and Sentry waits up to 1 s for queued events. Worst case measured with every default, a black-holed endpoint, a dead DSN and Serilog: about 7–8 s, inside Docker's 10 s stop grace period. Lower `ExportTimeout` if the app needs long to drain its own requests.
- **Export failures are swallowed** by OpenTelemetry and never reach application code; the masking processors never throw either.
- **Inert without settings:** with no key (or no endpoint), no telemetry is exported and one log line says so. Tests and CI need no setup. Exceptions are separate: a `SENTRY_DSN` alone still reports them to GlitchTip, because the DSN is GlitchTip's own credential.

## Local development: live traces and logs with no key and no stack

Run the standalone .NET Aspire Dashboard (spec D11), and point the app at its OTLP/HTTP port:

```bash
docker run --rm -it -p 18888:18888 -p 4318:18890 mcr.microsoft.com/dotnet/aspire-dashboard:latest
```

```bash
AMIRACLE_INGEST_ENDPOINT=http://localhost:4318 dotnet run
```

Open `http://localhost:18888` (the login token is printed in the container's output). With an endpoint but no key, the package exports without credentials, which is exactly what the dashboard expects.

## Serilog

Apps that log through Serilog add **AMiracle.Monitoring.Serilog** and send its events with the same endpoint, key and identity:

```csharp
using AMiracle.Monitoring; // WriteTo.AMiracleMonitoring

builder.AddAMiracleMonitoring(o => o.ExportLogs = false);
builder.Services.AddSerilog((services, log) => log
    .ReadFrom.Configuration(builder.Configuration)
    .WriteTo.AMiracleMonitoring(services));
```

Nothing is exported twice. `AddSerilog` replaces the logger factory, so the `ILogger` export path never sees the events; `ExportLogs = false` makes that explicit. The sink ignores `OTEL_EXPORTER_OTLP_*` environment variables, so nothing can redirect it, or the key, elsewhere.

Replacing the logger factory also removes Sentry's logging integration, **in web apps and worker services alike**: `LogError` no longer reaches GlitchTip, and log breadcrumbs disappear. Unhandled exceptions in web requests are still reported (that is middleware, not logging). Keep Microsoft's logging with `AddSerilog(..., writeToProviders: true)`, which keeps both; otherwise add the `Sentry.Serilog` sink, which bypasses this package's breadcrumb masking.

## Versioning and publishing

- **Versioning:** semantic versioning, starting at `0.1.0`, with both packages released together.
- **Feed:** **GitHub Packages** in the AMiracle.Monitoring repository, chosen because the code already lives on GitHub and its apps' CI can authenticate to it with their existing tokens. Publishing starts when the pilot needs it (plan Task 10).
- **Publishing:** push a tag `dotnet-v<version>` (matching `<Version>` in both projects). `.github/workflows/dotnet-packages.yml` tests, packs and pushes with the workflow's own token. An app restoring from the feed needs a token with `read:packages`.
- **Until then, on one machine:** `.\sdks\dotnet\pack-local.ps1` builds both packages into `%USERPROFILE%\.nuget\amiracle-local`; register that folder in the app with `dotnet nuget add source "$env:USERPROFILE\.nuget\amiracle-local" -n amiracle-local`. Builds elsewhere (CI) cannot see it.
