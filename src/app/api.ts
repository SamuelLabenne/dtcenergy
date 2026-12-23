const url = import.meta.env.PUBLIC_SUPABASE_URL;
const key = import.meta.env.PUBLIC_SUPABASE_PUBLISHABLE_KEY;

export class NotConnectedError extends Error {}

export class ApiError extends Error {
  constructor(route: string, readonly status: number) { super(`${route} failed: ${status}`); }
}

/** Calls the edge function (supabase/functions/api). */
export async function callApi<T = unknown>(route: string, body: unknown, accessToken?: string): Promise<T> {
  if (!url || !key) throw new NotConnectedError();
  const response = await fetch(`${url}/functions/v1/api/${route}`, {
    method: 'POST',
    headers: {
      apikey: key,
      'Content-Type': 'application/json',
      ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new ApiError(route, response.status);
  return response.json();
}
