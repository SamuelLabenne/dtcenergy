export type Audience = 'private' | 'professional';

export const audience = () => (document.documentElement.dataset.audience as Audience) ?? 'private';

/** Switches the whole page, including the form, between the two audiences. */
export function setAudience(value: Audience) {
  document.documentElement.dataset.audience = value;
  document.querySelectorAll<HTMLElement>('[data-only]').forEach((el) => {
    el.hidden = el.dataset.only !== value;
    el.querySelectorAll<HTMLInputElement>('input').forEach((input) => (input.disabled = el.dataset.only !== value));
  });
  document.querySelectorAll('[data-audience-button]').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.getAttribute('data-audience-button') === value)),
  );
  const radio = document.querySelector<HTMLInputElement>(`[name=customer_type][value=${value}]`);
  if (radio) radio.checked = true;
}

// Shareable link for estate agents: ?voor=professioneel
export const audienceFromUrl = (): Audience =>
  new URLSearchParams(location.search).get('voor') === 'professioneel' ? 'professional' : 'private';
