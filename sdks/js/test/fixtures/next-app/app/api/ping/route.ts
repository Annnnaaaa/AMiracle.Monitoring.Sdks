// This route's own handling is a server span; the `fetch` call it makes below is instrumented as
// a client span, a child of that server span (Task 6's test asserts both).
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const origin = new URL(request.url).origin;
  const response = await fetch(`${origin}/api/downstream`);
  const body = await response.text();
  return new Response(body, { status: 200 });
}
