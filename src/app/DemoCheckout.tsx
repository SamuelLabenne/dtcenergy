import { useEffect, useState } from 'preact/hooks';
import { callApi } from './api';
import { euro } from './labels';
import { path } from './supabase';

const params = new URLSearchParams(location.search);
const token = params.get('t');
const choices = { paid: 'Betaald', failed: 'Mislukt', cancelled: 'Geannuleerd', expired: 'Verlopen' };

/** Stands in for Mollie's own checkout page during the demo. */
export default function DemoCheckout() {
  const [amount, setAmount] = useState<string>();
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  useEffect(() => {
    callApi<{ amount_cents: number }>('payment-info', { token }).then((i) => setAmount(euro(i.amount_cents)), () => setState('error'));
  }, []);

  async function choose(status: string) {
    setState('busy');
    try {
      await callApi('demo-payment', { token, payment: params.get('p'), status });
      location.replace(`${path('/betalen/')}?t=${token}&terug=1`);
    } catch (e) {
      console.error(e);
      setState('error');
    }
  }

  return (
    <>
      <p class="notice"><strong>Testbetaling.</strong> Er wordt geen geld afgeschreven. Op de echte site komt hier de betaalpagina van Mollie.</p>
      <h1>Kies het resultaat</h1>
      {amount && <p>Bedrag: <strong>{amount}</strong></p>}
      <div class="actions">
        {Object.entries(choices).map(([status, label]) => (
          <button key={status} class={status === 'paid' ? 'button' : 'secondary'} disabled={state !== 'idle' || !amount}
            onClick={() => choose(status)}>{label}</button>
        ))}
      </div>
      {state === 'error' && <p class="bad" role="alert">Deze testbetaling is niet meer open. <a href={`${path('/betalen/')}?t=${token}`}>Terug naar de betaalpagina</a></p>}
    </>
  );
}
