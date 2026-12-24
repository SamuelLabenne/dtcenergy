// Business details in one place. Empty values are left out of the page.
export const site = {
  name: 'DTC Energy',
  title: 'EPC, asbestattest en elektrische keuring | DTC Energy',
  description:
    'EPC, asbestattest of elektrische keuring nodig voor een woning of bedrijfspand? Vraag online een offerte aan bij DTC Energy, voor particulieren en professionelen.',
  phone: '',
  email: '',
  vat: '',
  address: '',
  // Required on the legal pages
  legalName: '',
  companyNumber: '',
  epcNumber: '',
  asbestosNumber: '',
  inspectionBody: '',
  insurance: '',
};

const labels = {
  legalName: 'naam en rechtsvorm',
  address: 'adres',
  email: 'e-mailadres',
  phone: 'telefoonnummer',
  companyNumber: 'ondernemingsnummer',
  vat: 'btw-nummer',
  epcNumber: 'nummer',
  asbestosNumber: 'nummer',
  inspectionBody: 'naam van het organisme',
  insurance: 'verzekeraar en polisgebied',
};
type Detail = keyof typeof labels;
export const missing = (Object.keys(labels) as Detail[]).filter((k) => !site[k]);
/** For the legal pages: a missing detail stays visible as [detail]. */
export const shown = Object.fromEntries(
  (Object.keys(labels) as Detail[]).map((k) => [k, site[k] || `[${labels[k]}]`]),
) as Record<Detail, string>;
