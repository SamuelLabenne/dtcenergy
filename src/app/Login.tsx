import { useEffect, useState } from 'preact/hooks';
import { callApi } from './api';
import { currentRole, path, supabase } from './supabase';

type Step = 'checking' | 'form' | 'sent' | 'confirm' | 'expired';

export default function Login() {
  const [step, setStep] = useState<Step>('checking');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState<{ token_hash: string; type: 'magiclink' | 'signup' }>();

  async function enter() {
    const role = await currentRole();
    if (role) location.replace(path(role === 'admin' ? '/admin/' : '/portaal/'));
    return !!role;
  }

  useEffect(() => {
    const params = new URLSearchParams(location.hash.slice(1));
    const token_hash = params.get('token');
    if (token_hash) {
      history.replaceState(null, '', location.pathname);
      setToken({ token_hash, type: params.get('type') === 'signup' ? 'signup' : 'magiclink' });
      setStep('confirm');
    } else {
      enter().then((inside) => inside || setStep('form'), () => setStep('form'));
    }
  }, []);

  // A click is needed because mail scanners open links and would use them up.
  async function confirm() {
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.verifyOtp(token!);
    if (error) {
      setBusy(false);
      if (error.status && error.status < 500) return setStep('expired');
      return setError('Inloggen is niet gelukt. Probeer het opnieuw.');
    }
    try {
      if (!(await enter())) setStep('form');
    } catch {
      location.reload(); // logged in already, so the page sends them on
    }
  }

  async function request(event: Event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await callApi('login-link', { email });
      setStep('sent');
    } catch {
      setError('Versturen is niet gelukt. Controleer het adres en probeer het opnieuw.');
    }
    setBusy(false);
  }

  if (step === 'checking') return <p class="muted" role="status">Laden</p>;
  if (step === 'confirm')
    return (
      <>
        <h1>Welkom terug</h1>
        <p>Klik om in te loggen op uw portaal.</p>
        {error && <p class="bad" role="alert">{error}</p>}
        <button class="button" disabled={busy} onClick={confirm}>{busy ? 'Bezig met inloggen' : 'Inloggen'}</button>
      </>
    );
  if (step === 'sent')
    return (
      <>
        <h1>Kijk in uw mailbox</h1>
        <p>Is <strong>{email.trim()}</strong> bij ons bekend, dan ontvangt u binnen enkele minuten een loginlink. Kijk ook in uw spam.</p>
        <button class="secondary" onClick={() => setStep('form')}>Ander adres gebruiken</button>
      </>
    );
  return (
    <form onSubmit={request}>
      <h1>Inloggen</h1>
      {step === 'expired' && <p class="notice bad" role="alert">Deze link is verlopen of al gebruikt. Vraag een nieuwe aan.</p>}
      <p>Vul uw e-mailadres in. U krijgt een link om in te loggen, zonder wachtwoord.</p>
      <label class="field">E-mail
        <input type="email" required maxLength={254} autocomplete="email" value={email} onInput={(e) => setEmail(e.currentTarget.value)} />
      </label>
      {error && <p class="bad" role="alert">{error}</p>}
      <button class="button" disabled={busy}>{busy ? 'Bezig met versturen' : 'Stuur mij een loginlink'}</button>
    </form>
  );
}
