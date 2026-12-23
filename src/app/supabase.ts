import { createClient } from '@supabase/supabase-js';

export const supabase = createClient(
  import.meta.env.PUBLIC_SUPABASE_URL || 'http://localhost:1',
  import.meta.env.PUBLIC_SUPABASE_PUBLISHABLE_KEY || 'not-configured',
  { auth: { detectSessionInUrl: false } },
);

const base = import.meta.env.BASE_URL.replace(/\/$/, '');
export const path = (to: string) => `${base}${to}`;

export type Role = 'admin' | 'customer';

/** Role of the logged-in user, or null when nobody is logged in. */
export async function currentRole(): Promise<Role | null> {
  const { data } = await supabase.auth.getSession();
  if (!data.session) return null;
  const { data: profile, error } = await supabase
    .from('profiles').select('role').eq('id', data.session.user.id).maybeSingle();
  if (error) throw error;
  return profile?.role ?? null;
}

export async function logout() {
  await supabase.auth.signOut({ scope: 'local' });
  location.replace(path('/login/'));
}

/** Unwraps a Supabase answer: gives the data or throws. */
export async function get<T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<NonNullable<T>> {
  const { data, error } = await query;
  if (error) throw error;
  return data as NonNullable<T>;
}
