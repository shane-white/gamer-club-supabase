// Minimal replacements for the helpers we used from sift. sift pulls in a
// dependency from cdn.skypack.dev, which the Supabase bundler (Deno 2) refuses.

export function json(body: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { ...init, headers });
}

/** Ensures the request uses an allowed method and has the required headers. */
export function validateRequest(
  request: Request,
  terms: Record<string, { headers?: string[] }>,
): { error?: { message: string; status: number } } {
  const term = terms[request.method];
  if (!term) {
    return {
      error: { message: `method ${request.method} is not allowed`, status: 405 },
    };
  }

  const missingHeaders = (term.headers ?? []).filter(
    (header) => !request.headers.has(header),
  );
  if (missingHeaders.length > 0) {
    return {
      error: {
        message: `header(s) ${missingHeaders.join(", ")} not available`,
        status: 400,
      },
    };
  }

  return {};
}
