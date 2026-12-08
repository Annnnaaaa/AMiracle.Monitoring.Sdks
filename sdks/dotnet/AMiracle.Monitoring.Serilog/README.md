# AMiracle.Monitoring.Serilog

Sends Serilog events to AMiracle.Monitoring with the same endpoint, key and identity as **AMiracle.Monitoring.AspNetCore**: OTLP/HTTP protobuf, Bearer key, message template, properties, trace and span IDs.

```csharp
builder.AddAMiracleMonitoring(o => o.ExportLogs = false);
builder.Services.AddSerilog((services, log) => log.WriteTo.AMiracleMonitoring(services));
```

Inert when AMiracle.Monitoring is inert (no endpoint, or `Enabled = false`). See the AspNetCore package's README for the settings.
