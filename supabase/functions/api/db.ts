import { createClient } from 'npm:@supabase/supabase-js@2';
import type { Mail } from './email.ts';

export const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
export const preflight = () => new Response('ok', { headers: cors });
export const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

export const HOUR = 3_600_000;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export function ok<T>({ data, error }: { data: T; error: unknown }): NonNullable<T> {
  if (error) throw error;
  return data as NonNullable<T>;
}

export type Settings = { site_url: string; mail_from: string; notify_email: string; admin_emails: string[]; demo_payments: boolean };
export const getSettings = async () => ok(await db.from('settings').select('*').single()) as Settings;

// Daily limits per kind. The Resend account is shared, so a flood of requests
// here must not use up its quota.
const dailyLimit = {
  quote_request: 20, login_link: 40, document_ready: 40,
  payment_request: 40, payment_waiting: 40, payment_received: 40,
};
export type Kind = keyof typeof dailyLimit;

export async function countMails(kind: Kind, since: string, match: Record<string, string> = {}) {
  const { count, error } = await db.from('email_log')
    .select('id', { count: 'exact', head: true }).eq('kind', kind).gte('created_at', since).match(match);
  if (error) throw error;
  return count ?? 0;
}

/**
 * Sends and logs one email. False when it did not go out. The content can be a
 * function: it then runs after the log row is claimed, so only one caller makes
 * a login link (a second link would cancel the first).
 */
export async function send(
  kind: Kind, from: string, to: string, content: Mail | (() => Promise<Mail>), about: { order_id?: string; document_id?: string } = {},
): Promise<boolean> {
  if ((await countMails(kind, ago(24 * HOUR))) >= dailyLimit[kind]) {
    console.error(`daily limit reached for ${kind}`);
    return false;
  }
  const { data: log, error: refused } = await db.from('email_log').insert({ kind, recipient: to, ...about }).select('id').single();
  if (refused?.code === '23505') return true; // this confirmation went out before
  if (refused) throw refused;
  let error: string | null = null;
  try {
    const mail = typeof content === 'function' ? await content() : content;
    const { site_url } = await getSettings();
    const key = Deno.env.get('RESEND_API_KEY');
    if (!key) throw new Error('RESEND_API_KEY is not set');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `dtc-${log.id}` },
      body: JSON.stringify({ from, to: [to], subject: mail.subject, html: mail.html.replace('{{site}}', site_url), text: `${mail.text}\n\nPrivacy: ${site_url}/privacy/`, reply_to: mail.replyTo }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 300)}`);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    console.error(kind, error);
  }
  await db.from('email_log').update({ status: error ? 'failed' : 'sent', error }).eq('id', log.id);
  return !error;
}
