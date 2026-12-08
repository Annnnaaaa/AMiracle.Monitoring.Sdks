// The target of /api/ping's own fetch call -- just enough of a handler to answer with 200.
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  return new Response("pong", { status: 200 });
}
