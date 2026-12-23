import { ago, countMails, db, getSettings, HOUR, ok, send, type Settings } from './db.ts';
import { loginMail } from './email.ts';

/** One-time login address for a known customer or admin, otherwise null. */
export async function loginUrl(s: Settings, email: string): Promise<string | null> {
  const isAdmin = s.admin_emails.includes(email);
  const { data: customer, error } = await db.from('customers').select('id').eq('email', email).maybeSingle();
  if (error) throw error;
  if (!isAdmin && !customer) return null;

  const [found] = ok(await db.rpc('login_identity', { p_email: email })) as { user_id: string; trusted: boolean }[];
  if (found && !found.trusted) {
    // Somebody signed up with this address on their own, maybe with a password
    // we know nothing about. Never link that account: replace it.
    ok(await db.auth.admin.deleteUser(found.user_id));
  }
  if (!found?.trusted) {
    const id = ok(await db.auth.admin.createUser({ email, email_confirm: true })).user!.id;
    ok(
      await db.from('profiles')
        .upsert({ id, role: isAdmin ? 'admin' : 'customer', customer_id: customer?.id ?? null })
        .select(),
    );
  }
  const link = ok(await db.auth.admin.generateLink({ type: 'magiclink', email })).properties!;
  // In the fragment, so the token never reaches a server log.
  return `${s.site_url}/login/#token=${encodeURIComponent(link.hashed_token)}&type=${link.verification_type}`;
}

export async function sendLoginLink(email: string) {
  if ((await countMails('login_link', ago(60_000), { recipient: email })) >= 1) return;
  if ((await countMails('login_link', ago(HOUR), { recipient: email })) >= 5) return;
  const s = await getSettings();
  const url = await loginUrl(s, email);
  if (url) await send('login_link', s.mail_from, email, loginMail(url));
}
