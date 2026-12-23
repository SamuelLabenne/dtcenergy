import { useEffect, useState } from 'preact/hooks';
import { ApiError, callApi } from './api';
import { euro, serviceName } from './labels';
import { path } from './supabase';

type Info = {
  number: number; address: string; services: (keyof typeof serviceName)[]; amount_cents: number;
  state: 'open' | 'paid' | 'closed'; last: string | null; has_document: boolean;
};
const params = new URLSearchParams(location.search);
const token = params.get('t');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const problems: Record<string, string> = {
  failed: 'De betaling is niet gelukt. U kunt het opnieuw proberen.',
  expired: 'De betaling is verlopen. U kunt het opnieuw proberen.',
  cancelled: 'U heeft de betaling geannuleerd. U kunt het opnieuw proberen.',
};

/** Payment page. Works without login: the address holds a secret token. */
export default function Pay() {
  const [info, setInfo] = useState<Info>();
  const [error, setError] = useState<'' | 'unknown' | 'load' | 'start'>('');
  const [checking, setChecking] = useState(params.has('terug'));
  const [busy, setBusy] = useState(false);

  async function load() {
    setError('');
    try {
      // Back from Mollie: the result can take a few seconds to arrive.
      for (let i = 0; ; i++) {
        const now = await callApi<Info>('payment-info', { token });
        setInfo(now);
        if (!params.has('terug') || now.state !== 'open' || now.last !== 'open' || i >= 5) break;
        await wait(2000);
      }
    } catch (e) {
      console.error(e);
      setError(e instanceof ApiError && e.status === 404 ? 'unknown' : 'load');
    }
    setChecking(false);
  }
  useEffect(() => {
    if (token) load(); else setError('unknown');
    // The browser's back button can bring back this page with a stuck button.
    const shown = (e: PageTransitionEvent) => { if (e.persisted) { setBusy(false); load(); } };
    addEventListener('pageshow', shown);
    return () => removeEventListener('pageshow', shown);
  }, []);

  async function pay() {
    setBusy(true);
    setError('');
    try {
      location.assign((await callApi<{ url: string }>('start-payment', { token })).url);
    } catch (e) {
      console.error(e);
      setBusy(false);
      if (e instanceof ApiError && e.status === 409) load(); else setError('start');
    }
  }

  if (error === 'unknown')
    return <><h1>Deze betaallink werkt niet meer</h1><p>Gebruik de link in de laatste e-mail die u van ons kreeg, of log in op uw portaal.</p>
      <a class="secondary" href={path('/login/')}>Inloggen</a></>;
  if (error === 'load')
    return <p class="notice bad" role="alert">Laden is niet gelukt. <button class="link" onClick={load}>Opnieuw proberen</button></p>;
  if (!info) return <p class="muted" role="status">Laden</p>;
  if (info.state === 'paid')
    return <><h1>Betaald</h1><p>We hebben uw betaling van {euro(info.amount_cents)} voor {info.address} ontvangen.</p>
      <p>{info.has_document ? 'U krijgt een e-mail met een knop om uw attest te downloaden.' : 'U krijgt een e-mail zodra uw attest klaar is.'}</p>
      <a class="secondary" href={path('/portaal/')}>Naar mijn portaal</a></>;
  if (info.state === 'closed') return <><h1>Niets te betalen</h1><p>Voor dit dossier is er geen online betaling nodig.</p></>;
  if (checking) return <><h1>Even geduld</h1><p role="status">We controleren uw betaling.</p></>;
  return (
    <>
      <h1>Uw attest betalen</h1>
      {params.has('terug') && info.last && (
        problems[info.last] ? <p class="notice bad" role="status">{problems[info.last]}</p>
          : <p class="notice" role="status">We hebben nog geen betaling ontvangen. Heeft u net betaald? <button class="link" onClick={load}>Controleer opnieuw</button></p>
      )}
      <dl class="facts">
        <dt>Pand</dt><dd>{info.address}</dd>
        <dt>Attest</dt><dd>{info.services.map((s) => serviceName[s]).join(', ')}</dd>
        <dt>Dossier</dt><dd>{info.number}</dd>
        <dt>Te betalen</dt><dd><strong>{euro(info.amount_cents)}</strong> incl. btw</dd>
      </dl>
      {error === 'start' && <p class="bad" role="alert">Betalen lukt nu niet. Probeer het later opnieuw.</p>}
      <button class="button" disabled={busy} onClick={pay}>{busy ? 'Naar Mollie' : `Betaal ${euro(info.amount_cents)}`}</button>
      <p class="muted">U betaalt veilig via Mollie. Daarna krijgt u een e-mail om uw attest te downloaden.</p>
    </>
  );
}
