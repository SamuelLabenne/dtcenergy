export type Mail = { subject: string; html: string; text: string; replyTo?: string };

const esc = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

function layout(title: string, body: string, button?: { label: string; url: string }) {
  const action = button
    ? `<p style="margin:28px 0"><a href="${esc(button.url)}" style="background:#ffd02e;color:#14202f;font-weight:bold;text-decoration:none;padding:14px 24px;border-radius:8px;display:inline-block">${esc(button.label)}</a></p>
       <p style="color:#53606f;font-size:14px">Werkt de knop niet? Kopieer deze link:<br><a href="${esc(button.url)}" style="color:#12397a;word-break:break-all">${esc(button.url)}</a></p>`
    : '';
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>${esc(title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#edf3fb;font-family:Arial,Helvetica,sans-serif;color:#14202f;font-size:16px;line-height:1.5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" style="max-width:560px;background:#ffffff;border-radius:12px" cellpadding="0" cellspacing="0">
<tr><td style="background:#12397a;color:#ffffff;padding:18px 28px;font-size:20px;border-radius:12px 12px 0 0"><b>DTC</b> Energy</td></tr>
<tr><td style="padding:28px"><h1 style="margin:0 0 16px;font-size:24px;line-height:1.2">${esc(title)}</h1>${body}${action}</td></tr>
</table>
<p style="font-size:13px;color:#53606f"><a href="{{site}}/privacy/" style="color:#53606f">Hoe we met uw gegevens omgaan</a></p></td></tr></table></body></html>`;
}

const services: Record<string, string> = { epc: 'EPC', asbestos: 'Asbestattest', electrical: 'Elektrische keuring', other: 'Iets anders' };
const list = (codes: string[]) => codes.map((c) => services[c] ?? c).join(', ');
const euro = (cents: number) => new Intl.NumberFormat('nl-BE', { style: 'currency', currency: 'EUR' }).format(cents / 100);

export function loginMail(url: string): Mail {
  return {
    subject: 'Inloggen bij DTC Energy',
    html: layout(
      'Uw loginlink',
      '<p>Klik op de knop om in te loggen. De link werkt één keer en is een uur geldig.</p><p>Heeft u dit niet gevraagd? Dan hoeft u niets te doen.</p>',
      { label: 'Inloggen', url },
    ),
    text: `Log in bij DTC Energy via deze link. De link werkt één keer en is een uur geldig.\n\n${url}\n\nHeeft u dit niet gevraagd? Dan hoeft u niets te doen.`,
  };
}

export function documentMail(d: { name: string; fileName: string; address: string; url: string }): Mail {
  return {
    subject: `Document beschikbaar: ${oneLine(d.address)}`,
    html: layout(
      'Document beschikbaar',
      `<p>Dag ${esc(d.name)},</p><p>Er staat een nieuw document voor u klaar in uw portaal.</p>
       <p><b>${esc(d.fileName)}</b><br>${esc(d.address)}</p><p>Log in met dit e-mailadres om het te downloaden.</p>`,
      { label: 'Naar mijn portaal', url: d.url },
    ),
    text: `Dag ${d.name},\n\nEr staat een nieuw document voor u klaar in uw portaal.\n\n${d.fileName}\n${d.address}\n\nLog in met dit e-mailadres om het te downloaden:\n${d.url}`,
  };
}

export function payMail(d: { name: string; address: string; services: string[]; cents: number; url: string }): Mail {
  return {
    subject: `Uw attest is klaar: ${oneLine(d.address)}`,
    html: layout(
      'Uw attest is klaar',
      `<p>Dag ${esc(d.name)},</p><p>Het attest voor uw pand is klaar. Na betaling kunt u het downloaden.</p>
       <p><b>${esc(d.address)}</b><br>${esc(list(d.services))}<br>Te betalen: <b>${esc(euro(d.cents))}</b> (incl. btw)</p>`,
      { label: `Betaal ${euro(d.cents)}`, url: d.url },
    ),
    text: `Dag ${d.name},\n\nHet attest voor uw pand is klaar. Na betaling kunt u het downloaden.\n\n${d.address}\n${list(d.services)}\nTe betalen: ${euro(d.cents)} (incl. btw)\n\nBetalen:\n${d.url}`,
  };
}

export function waitingMail(d: { name: string; address: string; online: boolean }): Mail {
  const wait = d.online
    ? 'We wachten nog op de betaling. Zodra die binnen is, krijgt u een e-mail om het attest te downloaden.'
    : 'We geven het vrij zodra de factuur betaald is. U krijgt dan een e-mail.';
  return {
    subject: `Attest klaar, wacht op betaling: ${oneLine(d.address)}`,
    html: layout('Het attest is klaar', `<p>Dag ${esc(d.name)},</p><p>Het attest voor <b>${esc(d.address)}</b> is klaar. ${wait}</p>`),
    text: `Dag ${d.name},\n\nHet attest voor ${d.address} is klaar. ${wait}`,
  };
}

export function paidMail(d: { name: string; address: string; cents: number; isPayer: boolean; hasDocument: boolean; url: string }): Mail {
  const paid = d.isPayer ? `We hebben uw betaling van ${euro(d.cents)} ontvangen. Bedankt.` : 'De betaling is ontvangen.';
  const next = d.hasDocument
    ? 'Het attest staat klaar in uw portaal. De knop logt u in, werkt één keer en is een uur geldig. Daarna vraagt u op de loginpagina een nieuwe link aan.'
    : 'U krijgt een e-mail zodra het attest klaar is.';
  return {
    subject: `${d.hasDocument ? 'Uw attest staat klaar' : 'Betaling ontvangen'}: ${oneLine(d.address)}`,
    html: layout(
      d.hasDocument ? 'Uw attest staat klaar' : 'Betaling ontvangen',
      `<p>Dag ${esc(d.name)},</p><p>${esc(paid)}</p><p><b>${esc(d.address)}</b></p><p>${next}</p>`,
      { label: d.hasDocument ? 'Attest downloaden' : 'Naar mijn portaal', url: d.url },
    ),
    text: `Dag ${d.name},\n\n${paid}\n\n${d.address}\n\n${next}\n\n${d.url}`,
  };
}

export function requestMail(r: Record<string, any>, url: string): Mail {
  const rows = [
    ['Type', r.customer_type === 'professional' ? 'Professioneel' : 'Particulier'],
    ['Gevraagd', list(r.services)],
    ['Naam', r.name],
    ['Bedrijf', r.company_name],
    ['Btw-nummer', r.vat_number],
    ['E-mail', r.email],
    ['Telefoon', r.phone],
    ['Pand', `${r.property_street}, ${r.property_postal_code} ${r.property_city}`],
    ['Opmerking', r.message],
  ].filter(([, value]) => value);
  return {
    subject: `Nieuwe aanvraag: ${oneLine(r.name)}, ${oneLine(r.property_city)}`,
    replyTo: r.email,
    html: layout(
      'Nieuwe offerteaanvraag',
      `<table cellpadding="0" cellspacing="0" style="width:100%">${rows
        .map(([k, v]) => `<tr><td style="padding:6px 16px 6px 0;color:#53606f;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;white-space:pre-line">${esc(v)}</td></tr>`)
        .join('')}</table>`,
      { label: 'Bekijk de aanvraag', url },
    ),
    text: `${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${url}`,
  };
}
