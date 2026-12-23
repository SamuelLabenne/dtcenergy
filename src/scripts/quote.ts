const url = import.meta.env.PUBLIC_SUPABASE_URL;
const key = import.meta.env.PUBLIC_SUPABASE_PUBLISHABLE_KEY;

export class NotConnectedError extends Error {}

/** Stores a request in Supabase. Visitors can insert, never read. */
export async function sendQuoteRequest(request: Record<string, unknown>) {
  if (!url || !key) throw new NotConnectedError();
  const response = await fetch(`${url}/rest/v1/quote_requests`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Quote request failed: ${response.status}`);
}
