// A local HTTP server that records every request it receives, for Task 2's Node tests (and
// reused by Tasks 3 and 5): `/v1/{traces,logs,metrics}` (OTLP/HTTP+protobuf, Telemetry.cs's
// contract) and Sentry envelopes at `/api/:id/envelope/`. It answers every request with 200 so
// exporters never see a failure and retry/backoff noise; tests inspect `requests` or `waitFor`
// instead of the response.
//
// API: `startReceiver()` -> a `Receiver` with `url`, `requests`, `waitFor(predicate)`, decode
// helpers for the two OTLP protobuf bodies, an envelope parser for Sentry, and `stop()`.

import { createServer, type IncomingMessage, type Server } from "node:http";
import { inflateRawSync } from "node:zlib";
import * as protobuf from "protobufjs";

export interface RecordedRequest {
  method: string;
  path: string;
  contentType?: string;
  authorization?: string;
  /** Every header, lowercased by Node's http module -- for checks the convenience fields above don't cover (e.g. traceparent). */
  headers: Record<string, string | string[] | undefined>;
  /** Raw, undecoded body. */
  body: Buffer;
}

export interface DecodedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** OTel SpanKind: 1=internal, 2=server, 3=client, 4=producer, 5=consumer. */
  kind: number;
  attributes: Record<string, unknown>;
}

export interface DecodedLogRecord {
  severityNumber: number;
  severityText?: string;
  body: unknown;
  traceId?: string;
  spanId?: string;
  attributes: Record<string, unknown>;
}

export interface EnvelopeItem {
  header: Record<string, unknown>;
  payload: unknown;
}

export interface ParsedEnvelope {
  header: Record<string, unknown>;
  items: EnvelopeItem[];
}

/**
 * One uploaded artifact bundle's own manifest, after it has actually been fully assembled on
 * this receiver (every chunk it names has been uploaded) -- rebuilt by concatenating the chunks
 * in the order the assemble request lists them, parsing the `SYSB`+version+zip container
 * `@sentry/cli` produces, and decoding its `manifest.json` entry. `files` maps each zip entry
 * name to the public `url` sentry-cli recorded for it (and any `headers`, such as `debug-id`) --
 * this is the one place that proves what was actually uploaded names things as `~/_next/static/
 * ...`, not just that *some* bytes landed somewhere (Task 6 review, finding 1).
 */
export interface ArtifactManifest {
  org?: string;
  project?: string;
  release?: string;
  debug_id?: string;
  files: Record<string, { type?: string; url: string; headers?: Record<string, string> }>;
}

export interface Receiver {
  url: string;
  requests: RecordedRequest[];
  /** Resolves with the matching requests as soon as `predicate` is true, or rejects after `timeoutMs` (default 5000). */
  waitFor(predicate: (requests: RecordedRequest[]) => boolean, timeoutMs?: number): Promise<RecordedRequest[]>;
  decodeTraces(request: RecordedRequest): DecodedSpan[];
  decodeLogs(request: RecordedRequest): DecodedLogRecord[];
  parseEnvelope(request: RecordedRequest): ParsedEnvelope;
  /** Every artifact bundle this receiver has successfully reassembled from its uploaded chunks
   *  so far, oldest first -- see `ArtifactManifest`'s own doc comment. */
  artifactManifests: ArtifactManifest[];
  /**
   * When `true`, every GlitchTip-style chunk-upload/artifact-bundle-assemble request below
   * answers `500` instead of succeeding -- Task 6 review's "a failing upload (receiver 500):
   * build succeeds, maps deleted, one warning" case. Every other path this receiver already
   * serves (OTLP, Sentry envelopes) is unaffected; set back to `false` to simulate recovery.
   */
  simulateUploadFailure: boolean;
  stop(): Promise<void>;
}

// A minimal, field-subset mirror of opentelemetry-proto's common/resource/trace/logs .proto
// files: protobuf is forward-compatible with a subset of fields (as long as field numbers
// match), so this only needs the fields these tests read.
const PROTO_SOURCE = `
syntax = "proto3";

message AnyValue {
  oneof value {
    string string_value = 1;
    bool bool_value = 2;
    int64 int_value = 3;
    double double_value = 4;
    ArrayValue array_value = 5;
    KeyValueList kv_list_value = 6;
    bytes bytes_value = 7;
  }
}
message ArrayValue { repeated AnyValue values = 1; }
message KeyValueList { repeated KeyValue values = 1; }
message KeyValue { string key = 1; AnyValue value = 2; }
message InstrumentationScope { string name = 1; string version = 2; }
message Resource { repeated KeyValue attributes = 1; }

message Span {
  bytes trace_id = 1;
  bytes span_id = 2;
  bytes parent_span_id = 4;
  string name = 5;
  int32 kind = 6;
  fixed64 start_time_unix_nano = 7;
  fixed64 end_time_unix_nano = 8;
  repeated KeyValue attributes = 9;
}
message ScopeSpans { InstrumentationScope scope = 1; repeated Span spans = 2; }
message ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
message TracesData { repeated ResourceSpans resource_spans = 1; }

message LogRecord {
  fixed64 time_unix_nano = 1;
  int32 severity_number = 2;
  string severity_text = 3;
  AnyValue body = 5;
  repeated KeyValue attributes = 6;
  bytes trace_id = 9;
  bytes span_id = 10;
}
message ScopeLogs { InstrumentationScope scope = 1; repeated LogRecord log_records = 2; }
message ResourceLogs { Resource resource = 1; repeated ScopeLogs scope_logs = 2; }
message LogsData { repeated ResourceLogs resource_logs = 1; }
`;

const root = protobuf.parse(PROTO_SOURCE).root;
const TracesData = root.lookupType("TracesData");
const LogsData = root.lookupType("LogsData");

function toHex(value: unknown): string | undefined {
  if (value == null) return undefined;
  const bytes = value as Uint8Array;
  return bytes.length === 0 ? undefined : Buffer.from(bytes).toString("hex");
}

function anyValueToJs(value: Record<string, unknown> | undefined): unknown {
  if (!value) return undefined;
  if ("stringValue" in value) return value["stringValue"];
  if ("boolValue" in value) return value["boolValue"];
  if ("intValue" in value) return value["intValue"];
  if ("doubleValue" in value) return value["doubleValue"];
  return undefined;
}

function attributesToRecord(attrs: Array<{ key: string; value?: Record<string, unknown> }> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of attrs ?? []) out[a.key] = anyValueToJs(a.value);
  return out;
}

interface MultipartPart {
  name?: string;
  filename?: string;
  data: Buffer;
}

/**
 * A real (if minimal) multipart/form-data parser, binary-safe throughout (every search is a
 * `Buffer.indexOf` for the EXACT boundary token from `contentType`, never a string search for a
 * generic `"--"` -- the chunk's own binary payload is a zip archive, and a generic separator
 * pattern has real odds of occurring by chance inside ~180KB of compressed data; confirmed the
 * hard way while building this, see this task's report). sentry-cli may batch several chunks
 * into one request (per `chunksPerRequest`), each its own part -- this returns all of them.
 */
function parseMultipart(contentType: string | undefined, body: Buffer): MultipartPart[] {
  const boundaryMatch = contentType?.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundaryToken = boundaryMatch ? boundaryMatch[1] ?? boundaryMatch[2] : undefined;
  if (!boundaryToken) return [];
  const boundary = Buffer.from(`--${boundaryToken}`);
  const headerEndMarker = Buffer.from("\r\n\r\n");
  const parts: MultipartPart[] = [];

  let searchFrom = 0;
  for (;;) {
    const boundaryStart = body.indexOf(boundary, searchFrom);
    if (boundaryStart === -1) break;
    const afterBoundary = boundaryStart + boundary.length;
    if (body.subarray(afterBoundary, afterBoundary + 2).toString("latin1") === "--") break; // the terminal boundary

    const partStart = afterBoundary + 2; // skip the CRLF ending the boundary's own line
    const nextBoundaryStart = body.indexOf(boundary, partStart);
    if (nextBoundaryStart === -1) break;
    const partEnd = nextBoundaryStart - 2; // the CRLF immediately before the next boundary is not part data

    const headerEnd = body.indexOf(headerEndMarker, partStart);
    if (headerEnd === -1 || headerEnd > partEnd) {
      searchFrom = nextBoundaryStart;
      continue;
    }
    const headerText = body.subarray(partStart, headerEnd).toString("latin1");
    const name = headerText.match(/name="([^"]*)"/i)?.[1];
    const filename = headerText.match(/filename="([^"]*)"/i)?.[1];
    parts.push({ name, filename, data: body.subarray(headerEnd + headerEndMarker.length, partEnd) });

    searchFrom = nextBoundaryStart;
  }
  return parts;
}

// `@sentry/cli`'s own artifact-bundle container: a 4-byte magic (`SYSB`), a 4-byte little-endian
// version, then a standard zip archive -- confirmed by capturing and byte-inspecting a real
// chunk-upload request (this task's report). The zip's own internal offsets (its End-Of-Central-
// Directory record's central-directory offset, and each central-directory entry's local-header
// offset) are relative to byte 0 of this WHOLE container (the 8-byte magic+version included),
// not to byte 0 of the zip data that happens to start at byte 8 -- also confirmed the hard way:
// subtracting those 8 bytes first looked "almost right" (a valid-looking EOCD record) but pointed
// the central directory 8 bytes short of where the real `PK\x01\x02` entries actually start.
const ARTIFACT_BUNDLE_MAGIC = "SYSB";
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function readZipCentralDirectory(buf: Buffer): ZipEntry[] {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("no zip End-Of-Central-Directory record found");

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let offset = buf.readUInt32LE(eocdOffset + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(offset) !== ZIP_CENTRAL_DIR_SIGNATURE) throw new Error(`bad zip central directory entry at offset ${offset}`);
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.push({ name, compressionMethod, compressedSize, localHeaderOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntryData(buf: Buffer, entry: ZipEntry): Buffer {
  const localHeader = entry.localHeaderOffset;
  const nameLength = buf.readUInt16LE(localHeader + 26);
  const extraLength = buf.readUInt16LE(localHeader + 28);
  const dataStart = localHeader + 30 + nameLength + extraLength;
  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
  return entry.compressionMethod === 0 ? compressed : inflateRawSync(compressed);
}

/** Parses one fully-reassembled artifact bundle (every chunk concatenated in order) into its own
 *  `manifest.json` entry. Throws if the container's magic is wrong or the zip structure is
 *  unreadable -- a caller only calls this once every chunk an assemble request named is known. */
function readArtifactManifest(bundle: Buffer): ArtifactManifest {
  if (bundle.subarray(0, 4).toString("latin1") !== ARTIFACT_BUNDLE_MAGIC) {
    throw new Error(`artifact bundle does not start with the expected '${ARTIFACT_BUNDLE_MAGIC}' magic`);
  }
  const entries = readZipCentralDirectory(bundle);
  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) throw new Error("artifact bundle has no manifest.json entry");
  const manifestBytes = readZipEntryData(bundle, manifestEntry);
  return JSON.parse(manifestBytes.toString("utf8")) as ArtifactManifest;
}

export async function startReceiver(bindHost = "127.0.0.1"): Promise<Receiver> {
  const requests: RecordedRequest[] = [];
  const waiters: Array<{ predicate: (r: RecordedRequest[]) => boolean; resolve: (r: RecordedRequest[]) => void }> = [];
  // GlitchTip-style chunk-upload + artifact-bundle-assemble state, for `withAMiracle`'s source-map
  // upload (Task 6 review, controller ruling R15): `@sentry/cli`'s `sourcemaps upload` probes
  // `GET .../chunk-upload/` for server capabilities, `POST`s the assemble request with a checksum
  // per chunk, uploads any chunk the assemble response lists as missing, then assembles again --
  // confirmed against a real `sentry-cli` binary and a logging mock server (this task's report).
  const chunkBytes = new Map<string, Buffer>(); // checksum -> raw chunk bytes, for reassembly
  const assembledBundleChecksums = new Set<string>(); // dedup: reassemble+parse a bundle at most once
  const artifactManifests: ArtifactManifest[] = [];
  let receiverUrl = "";
  const state = { simulateUploadFailure: false };

  function notifyWaiters(): void {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.predicate(requests)) {
        waiters[i]!.resolve(requests);
        waiters.splice(i, 1);
      }
    }
  }

  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = req.url ?? "/";
      const method = req.method ?? "GET";
      requests.push({
        method,
        path,
        contentType: req.headers["content-type"],
        authorization: req.headers["authorization"],
        headers: { ...req.headers },
        body,
      });
      notifyWaiters();
      res.setHeader("content-type", "application/json");

      if (path.includes("/chunk-upload/") || path.includes("/assemble/")) {
        if (state.simulateUploadFailure) {
          res.statusCode = 500;
          res.end(JSON.stringify({ detail: "simulated upload failure" }));
          return;
        }

        if (method === "GET" && path.includes("/chunk-upload/")) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              url: `${receiverUrl}${path}`,
              chunkSize: 8388608,
              chunksPerRequest: 64,
              maxFileSize: 2147483648,
              maxRequestSize: 33554432,
              concurrency: 8,
              hashAlgorithm: "sha1",
              accept: ["release_files", "artifact_bundles", "artifact_bundles_v2"],
            }),
          );
          return;
        }

        if (method === "POST" && path.includes("/chunk-upload/")) {
          for (const part of parseMultipart(req.headers["content-type"], body)) {
            if (part.filename) chunkBytes.set(part.filename, part.data);
          }
          res.statusCode = 200;
          res.end("{}");
          return;
        }

        if (method === "POST" && path.includes("/assemble/")) {
          let parsed: { checksum?: string; chunks?: string[]; projects?: string[]; version?: string } = {};
          try {
            parsed = JSON.parse(body.toString("utf8")) as typeof parsed;
          } catch {
            // malformed assemble body -- fall through and report everything missing below
          }
          const requestedChunks = parsed.chunks ?? [];
          const missingChunks = requestedChunks.filter((c) => !chunkBytes.has(c));
          if (missingChunks.length === 0) {
            // Every chunk is known: reassemble the bundle (concatenated in the order this
            // request lists them -- the receiver has no other way to know the real order) and
            // parse its manifest, once per unique bundle checksum (a caller may poll `assemble`
            // again after already getting "ok" once).
            if (parsed.checksum && !assembledBundleChecksums.has(parsed.checksum)) {
              assembledBundleChecksums.add(parsed.checksum);
              try {
                const bundle = Buffer.concat(requestedChunks.map((c) => chunkBytes.get(c)!));
                artifactManifests.push(readArtifactManifest(bundle));
              } catch (error) {
                // Surfaced through `artifactManifests` staying short of what a test expects,
                // rather than breaking the whole receiver over a parse bug in this test-only
                // reassembly path -- `sentry-cli` itself already got its "ok".
                console.warn(`otlp-receiver: failed to parse reassembled artifact bundle: ${(error as Error).message}`);
              }
            }
            res.statusCode = 200;
            res.end(JSON.stringify({ state: "ok", missingChunks: [] }));
          } else {
            res.statusCode = 200;
            res.end(JSON.stringify({ state: "not_found", missingChunks }));
          }
          return;
        }
      }

      res.statusCode = 200;
      res.end("{}");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, bindHost, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("receiver did not bind to a TCP port");
  const url = `http://127.0.0.1:${address.port}`;
  receiverUrl = url;

  return {
    url,
    requests,
    artifactManifests,
    get simulateUploadFailure() {
      return state.simulateUploadFailure;
    },
    set simulateUploadFailure(value: boolean) {
      state.simulateUploadFailure = value;
    },
    waitFor(predicate, timeoutMs = 5000) {
      if (predicate(requests)) return Promise.resolve(requests);
      return new Promise<RecordedRequest[]>((resolve, reject) => {
        const entry = { predicate, resolve };
        waiters.push(entry);
        const timer = setTimeout(() => {
          const index = waiters.indexOf(entry);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`waitFor timed out after ${timeoutMs}ms (${requests.length} request(s) recorded)`));
        }, timeoutMs);
        timer.unref?.();
      });
    },
    decodeTraces(request) {
      const decoded = TracesData.decode(request.body) as unknown as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }>;
      };
      const spans: DecodedSpan[] = [];
      for (const rs of decoded.resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const s of ss.spans ?? []) {
            spans.push({
              traceId: toHex(s["traceId"])!,
              spanId: toHex(s["spanId"])!,
              parentSpanId: toHex(s["parentSpanId"]),
              name: s["name"] as string,
              kind: s["kind"] as number,
              attributes: attributesToRecord(s["attributes"] as never),
            });
          }
        }
      }
      return spans;
    },
    decodeLogs(request) {
      const decoded = LogsData.decode(request.body) as unknown as {
        resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<Record<string, unknown>> }> }>;
      };
      const records: DecodedLogRecord[] = [];
      for (const rl of decoded.resourceLogs ?? []) {
        for (const sl of rl.scopeLogs ?? []) {
          for (const r of sl.logRecords ?? []) {
            records.push({
              severityNumber: r["severityNumber"] as number,
              severityText: r["severityText"] as string | undefined,
              body: anyValueToJs(r["body"] as never),
              traceId: toHex(r["traceId"]),
              spanId: toHex(r["spanId"]),
              attributes: attributesToRecord(r["attributes"] as never),
            });
          }
        }
      }
      return records;
    },
    parseEnvelope(request) {
      return parseSentryEnvelope(request.body);
    },
    stop() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Sentry's envelope wire format: a header JSON line, then repeating (item-header JSON line,
 * item payload) pairs, newline-delimited unless the item header gives an explicit byte
 * `length`. Every item this package sends is JSON (events, not attachments), so the payload is
 * parsed as JSON when possible.
 */
function parseSentryEnvelope(buf: Buffer): ParsedEnvelope {
  let offset = 0;
  const NEWLINE = 0x0a;

  function readLine(): Buffer {
    const idx = buf.indexOf(NEWLINE, offset);
    const end = idx === -1 ? buf.length : idx;
    const line = buf.subarray(offset, end);
    offset = idx === -1 ? buf.length : idx + 1;
    return line;
  }

  const headerLine = readLine().toString("utf8");
  const header = headerLine.length > 0 ? (JSON.parse(headerLine) as Record<string, unknown>) : {};

  const items: EnvelopeItem[] = [];
  while (offset < buf.length) {
    const itemHeaderLine = readLine();
    if (itemHeaderLine.length === 0) continue;
    const itemHeader = JSON.parse(itemHeaderLine.toString("utf8")) as Record<string, unknown>;

    let payloadBuf: Buffer;
    if (typeof itemHeader["length"] === "number") {
      const length = itemHeader["length"];
      payloadBuf = buf.subarray(offset, offset + length);
      offset += length;
      if (buf[offset] === NEWLINE) offset++;
    } else {
      payloadBuf = readLine();
    }

    let payload: unknown;
    try {
      payload = JSON.parse(payloadBuf.toString("utf8"));
    } catch {
      payload = payloadBuf;
    }
    items.push({ header: itemHeader, payload });
  }

  return { header, items };
}
