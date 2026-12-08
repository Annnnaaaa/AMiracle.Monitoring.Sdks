// Rendering this page is a plain server request (instrumented by the Node http instrumentation
// startMonitoring() installs through instrumentation.ts -- Task 6's test asserts a server span for
// this route).
export const dynamic = "force-dynamic";

export default function HomePage() {
  return <p>ok</p>;
}
