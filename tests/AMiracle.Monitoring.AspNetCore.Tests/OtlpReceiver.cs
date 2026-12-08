using System.Collections.Concurrent;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;

namespace AMiracle.Monitoring.AspNetCore.Tests;

/// <summary>
/// A real OTLP/HTTP endpoint on loopback that records every POST: what actually goes over
/// the wire, rather than what the exporter options say.
/// </summary>
public sealed class OtlpReceiver : IAsyncDisposable
{
    public sealed record Post(string Path, string? Authorization, string? ContentType, byte[] Body)
    {
        public string Text => Encoding.UTF8.GetString(Body);
    }

    readonly ConcurrentQueue<Post> _posts;
    readonly WebApplication _app;
    public string Url { get; }

    OtlpReceiver(WebApplication app, ConcurrentQueue<Post> posts, string url)
    {
        _app = app;
        _posts = posts;
        Url = url;
    }

    public IReadOnlyList<Post> All => [.. _posts];

    public static async Task<OtlpReceiver> StartAsync()
    {
        var b = WebApplication.CreateSlimBuilder();
        b.WebHost.UseUrls("http://127.0.0.1:0");
        var app = b.Build();
        var posts = new ConcurrentQueue<Post>();
        app.MapPost("/{**path}", async (HttpContext ctx) =>
        {
            using var ms = new MemoryStream();
            await ctx.Request.Body.CopyToAsync(ms);
            posts.Enqueue(new Post(ctx.Request.Path, ctx.Request.Headers.Authorization, ctx.Request.ContentType, ms.ToArray()));
            return Results.Ok();
        });
        await app.StartAsync();
        return new OtlpReceiver(app, posts, app.Urls.First());
    }

    /// <summary>Posts so far, waiting up to the timeout for one that matches.</summary>
    public async Task<IReadOnlyList<Post>> WaitFor(Func<Post, bool> match, int timeoutMs = 10_000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!_posts.Any(match) && DateTime.UtcNow < deadline) await Task.Delay(100);
        return [.. _posts];
    }

    public async ValueTask DisposeAsync() => await _app.DisposeAsync();
}
