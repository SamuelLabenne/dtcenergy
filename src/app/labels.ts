export const orderStatus = {
  draft: 'Concept', planned: 'In planning', visited: 'Bezocht', ready: 'Attest klaar',
  completed: 'Afgerond', cancelled: 'Geannuleerd',
} as const;
export const requestStatus = {
  new: 'Nieuw', contacted: 'Gecontacteerd', quoted: 'Offerte verstuurd', accepted: 'Aanvaard',
  declined: 'Geweigerd', spam: 'Spam',
} as const;
export const serviceName = { epc: 'EPC', asbestos: 'Asbestattest', electrical: 'Elektrische keuring', other: 'Iets anders' } as const;
export const billingMethod = { online: 'Online betalen', invoice: 'Factuur (Billit)' } as const;
export const paymentStatus = {
  open: 'Open', paid: 'Betaald', failed: 'Mislukt', expired: 'Verlopen', cancelled: 'Geannuleerd', refunded: 'Terugbetaald',
} as const;
export const mailKind = {
  document_ready: 'Document beschikbaar', payment_request: 'Betaalverzoek', payment_waiting: 'Wacht op betaling',
  payment_received: 'Betaling ontvangen', login_link: 'Loginlink', quote_request: 'Aanvraag',
} as const;
export const customerType = { private: 'Particulier', professional: 'Professioneel' } as const;

// Always Belgian time, wherever the viewer is.
const timeZone = 'Europe/Brussels';
const day = new Intl.DateTimeFormat('nl-BE', { day: 'numeric', month: 'short', year: 'numeric', timeZone });
const moment = new Intl.DateTimeFormat('nl-BE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone });
export const date = (iso: string) => day.format(new Date(iso));
export const dateTime = (iso: string) => moment.format(new Date(iso));

const money = new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' });
export const euro = (cents: number) => money.format(cents / 100);
/** "250" or "250,50" to cents, null when it is not an amount. */
export const toCents = (text: string) =>
  /^\d{1,5}([.,]\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text.trim().replace(',', '.')) * 100) : null;

/** ISO time to the value of a datetime-local input, in Belgian time. */
export const toInput = (iso: string) =>
  new Date(iso).toLocaleString('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).replace(' ', 'T');
/** And back. */
export function fromInput(value: string) {
  const asUtc = new Date(`${value}Z`).getTime();
  const offset = (at: number) => new Date(`${toInput(new Date(at).toISOString())}Z`).getTime() - at;
  return new Date(asUtc - offset(asUtc - offset(asUtc))).toISOString();
}

export type Address = { street: string; postal_code: string; city: string };
export const address = (p: Address) => `${p.street}, ${p.postal_code} ${p.city}`;
