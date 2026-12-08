import { afterEach, describe, expect, it } from "vitest";
import {
  activeSpanId,
  buildTraceparent,
  createContext,
  currentContext,
  currentParentSpanId,
  instrumentFetch,
  isSampledByRatio,
  parseTraceparent,
  resetFetchInstrumentationForTests,
  runInContext,
  startSpan,
} from "../../src/edge/tracer.js";
import { startReceiver, type Receiver } from "../support/otlp-receiver.js";

describe("tracer: traceparent parsing", () => {
  it("parses a valid W3C traceparent, including the sampled flag", () => {
    const sampled = parseTraceparent("00-11112222333344445555666677778888-1111222233334444-01");
    expect(sampled).toEqual({ traceId: "11112222333344445555666677778888", spanId: "1111222233334444", sampled: true });

    const unsampled = parseTraceparent("00-11112222333344445555666677778888-1111222233334444-00");
    expect(unsampled).toEqual({ traceId: "11112222333344445555666677778888", spanId: "1111222233334444", sampled: false });
  });

  it("is case-insensitive and trims whitespace", () => {
    const parsed = parseTraceparent("  00-ABCD2222333344445555666677778888-AAAA222233334444-01  ");
    expect(parsed?.traceId).toBe("abcd2222333344445555666677778888");
    expect(parsed?.spanId).toBe("aaaa222233334444");
  });

  it("rejects an all-zero trace id or span id (invalid per spec)", () => {
    expect(parseTraceparent("00-00000000000000000000000000000000-1111222233334444-01")).toBeUndefined();
    expect(parseTraceparent("00-11112222333344445555666677778888-0000000000000000-01")).toBeUndefined();
  });

  it("rejects malformed input", () => {
    expect(parseTraceparent(null)).toBeUndefined();
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent("")).toBeUndefined();
    expect(parseTraceparent("not-a-traceparent")).toBeUndefined();
    expect(parseTraceparent("01-11112222333344445555666677778888-1111222233334444-01")).toBeUndefined(); // unsupported version
  });

  it("round-trips through buildTraceparent, with the sampled flag", () => {
    const traceId = "11112222333344445555666677778888";
    const spanId = "1111222233334444";
    expect(parseTraceparent(buildTraceparent(traceId, spanId, true))).toEqual({ traceId, spanId, sampled: true });
    expect(parseTraceparent(buildTraceparent(traceId, spanId, false))).toEqual({ traceId, spanId, sampled: false });
  });
});

describe("tracer: isSampledByRatio", () => {
  it("ratio 1 always samples, ratio 0 never does, regardless of trace id", () => {
    for (const traceId of ["0".repeat(32), "f".repeat(32), "1".repeat(32)]) {
      expect(isSampledByRatio(traceId, 1)).toBe(true);
      expect(isSampledByRatio(traceId, 0)).toBe(false);
    }
  });

  it("the same trace id always samples the same way at a fixed ratio (deterministic, parent-based)", () => {
    const traceId = "ab".repeat(16);
    const first = isSampledByRatio(traceId, 0.5);
    for (let i = 0; i < 5; i++) expect(isSampledByRatio(traceId, 0.5)).toBe(first);
  });
});

function freshContext(continuation?: { traceId: string; spanId: string; sampled: boolean }) {
  return createContext({ resource: {}, tracePropagation: [], continuation, sampleRatio: 1 });
}

describe("tracer: startSpan parent/child, trace continuation and sampling", () => {
  it("the first span of a fresh context gets a fresh trace id", () => {
    const ctx = freshContext();
    const span = startSpan(ctx, "root", 2);
    span.end(0);
    expect(span.traceId).toHaveLength(32);
    expect(span.spanId).toHaveLength(16);
    expect(ctx.spans).toHaveLength(1);
  });

  it("a continuation (incoming traceparent) is used as the trace id, and its span id becomes the first span's parent", () => {
    const ctx = freshContext({ traceId: "1".repeat(32), spanId: "2".repeat(16), sampled: true });
    const span = startSpan(ctx, "root", 2, {}, "2".repeat(16));
    span.end(0);
    expect(span.traceId).toBe("1".repeat(32));
    expect(ctx.spans[0]!.parentSpanId).toBe("2".repeat(16));
  });

  it("an explicit parent span id is recorded on end()", () => {
    const ctx = freshContext();
    const root = startSpan(ctx, "root", 2);
    const child = startSpan(ctx, "child", 3, {}, root.spanId);
    child.end(0);
    root.end(0);

    expect(ctx.spans).toHaveLength(2);
    const childRecord = ctx.spans.find((s) => s.name === "child")!;
    const rootRecord = ctx.spans.find((s) => s.name === "root")!;
    expect(childRecord.traceId).toBe(rootRecord.traceId);
    expect(childRecord.parentSpanId).toBe(rootRecord.spanId);
  });

  it("end() is idempotent: a second call does not record the span twice", () => {
    const ctx = freshContext();
    const span = startSpan(ctx, "once", 2);
    span.end(0);
    span.end(0);
    expect(ctx.spans).toHaveLength(1);
  });

  it("an unsampled context (ratio 0, no continuation) records no spans at all", () => {
    const ctx = createContext({ resource: {}, tracePropagation: [], sampleRatio: 0 });
    expect(ctx.sampled).toBe(false);
    const span = startSpan(ctx, "work", 2);
    span.end(0);
    expect(ctx.spans).toHaveLength(0);
  });

  it("continuing a trace with an incoming sampled=false flag records no spans, ignoring the local ratio", () => {
    const ctx = createContext({
      resource: {},
      tracePropagation: [],
      continuation: { traceId: "3".repeat(32), spanId: "4".repeat(16), sampled: false },
      sampleRatio: 1, // would sample everything on its own; the incoming flag must win (parent-based)
    });
    expect(ctx.sampled).toBe(false);
    const span = startSpan(ctx, "work", 2);
    span.end(0);
    expect(ctx.spans).toHaveLength(0);
  });

  it("continuing a trace with an incoming sampled=true flag records spans, ignoring a local ratio of 0", () => {
    const ctx = createContext({
      resource: {},
      tracePropagation: [],
      continuation: { traceId: "5".repeat(32), spanId: "6".repeat(16), sampled: true },
      sampleRatio: 0,
    });
    expect(ctx.sampled).toBe(true);
    const span = startSpan(ctx, "work", 2);
    span.end(0);
    expect(ctx.spans).toHaveLength(1);
  });

  it("a full span buffer drops new spans (counted) instead of evicting earlier ones (spec A7)", () => {
    const ctx = createContext({ resource: {}, tracePropagation: [], sampleRatio: 1, maxSpans: 2 });
    for (let i = 0; i < 5; i++) startSpan(ctx, `span-${i}`, 2).end(0);
    expect(ctx.spans).toHaveLength(2);
    expect(ctx.spans.map((s) => s.name)).toEqual(["span-0", "span-1"]); // earliest kept
    expect(ctx.droppedSpanCount).toBe(3);
  });
});

describe("tracer: AsyncLocalStorage-backed ambient context", () => {
  it("runInContext makes the context visible to currentContext() across an await", async () => {
    const ctx = freshContext();
    await runInContext(ctx, undefined, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(currentContext()).toBe(ctx);
    });
  });

  it("two overlapping runInContext calls (interleaved via awaits) never see each other's context", async () => {
    const ctxA = freshContext();
    const ctxB = freshContext();
    const seenInA: Array<TraceContextLike> = [];
    const seenInB: Array<TraceContextLike> = [];

    async function run(ctx: ReturnType<typeof freshContext>, seen: TraceContextLike[], delays: number[]) {
      await runInContext(ctx, undefined, async () => {
        for (const d of delays) {
          await new Promise((r) => setTimeout(r, d));
          seen.push(currentContext());
        }
      });
    }

    await Promise.all([run(ctxA, seenInA, [5, 15, 5]), run(ctxB, seenInB, [10, 5, 10])]);

    expect(seenInA.every((c) => c === ctxA)).toBe(true);
    expect(seenInB.every((c) => c === ctxB)).toBe(true);
  });

  it("currentParentSpanId is scoped to the given context: a store from a different context is not trusted", async () => {
    const ctxA = freshContext();
    const ctxB = freshContext();
    await runInContext(ctxA, "aaaa222233334444", async () => {
      expect(currentParentSpanId(ctxA)).toBe("aaaa222233334444");
      expect(currentParentSpanId(ctxB)).toBeUndefined(); // ambient store belongs to ctxA, not ctxB
    });
  });

  it("a nested runInContext call sees the outer one's parent until it starts its own branch", async () => {
    const ctx = freshContext();
    await runInContext(ctx, "outer-parent", async () => {
      expect(currentParentSpanId(ctx)).toBe("outer-parent");
      await runInContext(ctx, "inner-parent", async () => {
        expect(currentParentSpanId(ctx)).toBe("inner-parent");
      });
      expect(currentParentSpanId(ctx)).toBe("outer-parent"); // restored after the nested call returns
    });
  });

  it("concurrent siblings (Promise.all) started from the same scope share the same parent, not nest under each other (review fix)", async () => {
    const ctx = freshContext();
    const seenParents: Array<string | undefined> = [];

    await runInContext(ctx, "server-span", async () => {
      // Each branch starts its OWN nested runInContext (as `EdgeHandle.span()`/the patched
      // `fetch` effectively do), but both read the SAME ambient parent ("server-span") at the
      // moment they start, before either branch's own nested call takes effect.
      await Promise.all([
        (async () => {
          seenParents.push(currentParentSpanId(ctx));
          await runInContext(ctx, "branch-a", async () => {
            await new Promise((r) => setTimeout(r, 10));
          });
        })(),
        (async () => {
          seenParents.push(currentParentSpanId(ctx));
          await runInContext(ctx, "branch-b", async () => {
            await new Promise((r) => setTimeout(r, 1));
          });
        })(),
      ]);
      // Back at the outer scope, unaffected by either branch's own nested call.
      expect(currentParentSpanId(ctx)).toBe("server-span");
    });

    expect(seenParents).toEqual(["server-span", "server-span"]);
  });
});

type TraceContextLike = ReturnType<typeof freshContext> | undefined;

describe("tracer: instrumentFetch", () => {
  let receiver: Receiver | undefined;
  let allowed: Receiver | undefined;

  afterEach(async () => {
    resetFetchInstrumentationForTests();
    await receiver?.stop();
    receiver = undefined;
    await allowed?.stop();
    allowed = undefined;
  });

  it("outside any active context, fetch passes through untouched (no span, no header added)", async () => {
    receiver = await startReceiver();
    instrumentFetch();

    await fetch(receiver.url + "/x");
    const reqs = await receiver.waitFor((rs) => rs.length > 0);
    expect(reqs[0]!.headers["traceparent"]).toBeUndefined();
  });

  it("inside an active context, an outgoing fetch to the request's own origin gets a traceparent and becomes a client span", async () => {
    receiver = await startReceiver();
    instrumentFetch();
    const host = new URL(receiver.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: host, sampleRatio: 1 });

    await runInContext(ctx, undefined, async () => {
      await fetch(receiver!.url + "/x");
    });

    const reqs = await receiver.waitFor((rs) => rs.length > 0);
    expect(String(reqs[0]!.headers["traceparent"])).toContain(ctx.traceId);

    const clientSpan = ctx.spans.find((s) => s.kind === 3);
    expect(clientSpan).toBeDefined();
  });

  it("a client (fetch) span is parented to the ambient parent span id, as a leaf -- it never becomes the parent of anything after it", async () => {
    receiver = await startReceiver();
    instrumentFetch();
    const host = new URL(receiver.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: host, sampleRatio: 1 });

    await runInContext(ctx, "server-span-id", async () => {
      await fetch(receiver!.url + "/x");
      // After the fetch resolves, the ambient parent is still the server span -- the fetch's own
      // span did not push itself as a new parent for anything that runs after it.
      expect(currentParentSpanId(ctx)).toBe("server-span-id");
    });

    const clientSpan = ctx.spans.find((s) => s.kind === 3)!;
    expect(clientSpan.parentSpanId).toBe("server-span-id");
  });

  it("two concurrent fetches inside one scope (Promise.all) are both parented to the same ambient span, as siblings (review fix)", async () => {
    receiver = await startReceiver();
    instrumentFetch();
    const host = new URL(receiver.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: host, sampleRatio: 1 });

    await runInContext(ctx, "server-span-id", async () => {
      await Promise.all([fetch(receiver!.url + "/a"), fetch(receiver!.url + "/b")]);
    });

    const clientSpans = ctx.spans.filter((s) => s.kind === 3);
    expect(clientSpans).toHaveLength(2);
    // Both are siblings of the server span, not of each other.
    for (const span of clientSpans) expect(span.parentSpanId).toBe("server-span-id");
    const spanIds = clientSpans.map((s) => s.spanId);
    expect(spanIds[0]).not.toBe(spanIds[1]);
  });

  it("inside an active context, an outgoing fetch to a host NOT in tracePropagation and not the own origin gets no traceparent", async () => {
    receiver = await startReceiver();
    instrumentFetch();
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: "some-other-origin.example", sampleRatio: 1 });

    await runInContext(ctx, undefined, async () => {
      await fetch(receiver!.url + "/x");
    });

    const reqs = await receiver.waitFor((rs) => rs.length > 0);
    expect(reqs[0]!.headers["traceparent"]).toBeUndefined();
  });

  it("a host in tracePropagation (not the own origin) still gets a traceparent", async () => {
    allowed = await startReceiver();
    instrumentFetch();
    const allowedHost = new URL(allowed.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [allowedHost], originHost: "some-other-origin.example", sampleRatio: 1 });

    await runInContext(ctx, undefined, async () => {
      await fetch(allowed!.url + "/y");
    });

    const reqs = await allowed.waitFor((rs) => rs.length > 0);
    expect(String(reqs[0]!.headers["traceparent"])).toContain(ctx.traceId);
  });

  it("an unsampled context propagates traceparent's sampled flag as 00", async () => {
    allowed = await startReceiver();
    instrumentFetch();
    const host = new URL(allowed.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: host, sampleRatio: 0 });
    expect(ctx.sampled).toBe(false);

    await runInContext(ctx, undefined, async () => {
      await fetch(allowed!.url + "/z");
    });

    const reqs = await allowed.waitFor((rs) => rs.length > 0);
    expect(String(reqs[0]!.headers["traceparent"])).toMatch(/-00$/);
  });

  it("a host in ignoreHosts (the package's own ingest/DSN host) is never turned into a span, and is called directly", async () => {
    receiver = await startReceiver();
    instrumentFetch();
    const host = new URL(receiver.url).host;
    const ctx = createContext({ resource: {}, tracePropagation: [], originHost: host, ignoreHosts: new Set([host]), sampleRatio: 1 });

    await runInContext(ctx, undefined, async () => {
      await fetch(receiver!.url + "/x");
    });

    await receiver.waitFor((rs) => rs.length > 0);
    expect(ctx.spans.filter((s) => s.name === "fetch")).toHaveLength(0);
  });

  it("instrumentFetch() is idempotent: calling it twice still patches fetch exactly once", async () => {
    const before = globalThis.fetch;
    instrumentFetch();
    const afterFirst = globalThis.fetch;
    instrumentFetch();
    const afterSecond = globalThis.fetch;
    expect(afterFirst).not.toBe(before);
    expect(afterSecond).toBe(afterFirst);
  });
});

describe("tracer: activeSpanId", () => {
  it("returns the innermost ambient span's ids, or undefined with no active scope", async () => {
    expect(activeSpanId()).toBeUndefined();
    const ctx = freshContext();
    await runInContext(ctx, undefined, async () => {
      expect(activeSpanId()).toBeUndefined(); // no parent set at the root
    });
    await runInContext(ctx, "some-span-id", async () => {
      expect(activeSpanId()).toEqual({ traceId: ctx.traceId, spanId: "some-span-id" });
    });
  });
});
