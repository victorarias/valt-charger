// The Vålt site, affinity.vålt.se, read and driven through its Blazor circuit.
import { Circuit, Cookies, get, type OpenSocket } from './circuit.ts';
import { find, texts, hasClass, type Elem } from './renderbatch.ts';

export const BASE = 'https://affinity.xn--vlt-ula.se';
const START = /^\s*start/i;
const STOP = /^\s*(stop|end)/i;
const UI_MS = 60_000;
const CLICK = { type: 'click', detail: 1, button: 0, buttons: 0, clientX: 0, clientY: 0, screenX: 0, screenY: 0, offsetX: 0, offsetY: 0, pageX: 0, pageY: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };

export class UiError extends Error {}

const label = (e: Elem) => texts(e).join(' ');
const buttons = (c: Circuit, re: RegExp) => find(c.roots, e => e.tag === 'button' && re.test(label(e)));

// An open circuit on the logged-in home page. Logs in when the saved cookies no longer do.
export async function openHome(cookies: Cookies, open: OpenSocket, email: string, password: string): Promise<Circuit> {
  let c = new Circuit(BASE, cookies, open);
  if (!new URL(await c.start('/')).pathname.startsWith('/Account/Login')) return c;
  // Not logged in: the circuit is on the login page.
  const input = (type: string) => find(c.roots, e => e.tag === 'input' && e.attrs.type === type)[0];
  const fill = async (e: Elem | undefined, v: string) => {
    if (!e) throw new UiError('login form not found');
    await c.dispatch(e.events.change, 'change', { value: v }, { componentId: e.componentId, fieldValue: v });
    await c.dispatch(e.events.blur, 'blur', { type: 'blur' }, { componentId: e.componentId, fieldValue: v });
  };
  await fill(input('email'), email);
  await fill(input('password'), password);
  const login = find(c.roots, e => e.tag === 'button' && label(e) === 'Login')[0];
  if (!login) throw new UiError('login button not found');
  await c.dispatch(login.events.click, 'click', CLICK);
  // The site hands the circuit's login to the cookie through a one-time forced navigation.
  await c.until(() => c.navigations.length > 0 || c.roots.some(r => texts(r).some(t => /incorrect/i.test(t))), UI_MS, 'login result');
  c.close();
  const nav = c.navigations[0];
  if (!nav) throw new UiError('login refused: incorrect email address or password');
  await (await get(new URL(nav.uri, BASE).href, cookies)).res.text();
  c = new Circuit(BASE, cookies, open);
  if (new URL(await c.start('/')).pathname.startsWith('/Account/Login')) { c.close(); throw new UiError('still on the login page after logging in'); }
  console.log('logged in to Vålt');
  return c;
}

function card(c: Circuit): Elem {
  const cards = find(c.roots, e => e.tag === 'button' && hasClass(e, 'station-button'));
  if (cards.length !== 1) throw new UiError(`expected exactly 1 charger card, found ${cards.length}`);
  return cards[0];
}

// The status line on the account's single charger card, e.g. "No cable connected".
export function status(c: Circuit): string {
  const lines = texts(card(c));
  if (lines.length < 2) throw new UiError(`charger card has ${lines.length} text lines, expected name and status`);
  return lines[lines.length - 1];
}

export type StartResult = { ok: true; already: boolean } | { ok: false; reason: string };

// Open the charger sheet and press its start button.
export async function pressStart(c: Circuit, dryRun: boolean): Promise<StartResult> {
  await c.dispatch(card(c).events.click, 'click', CLICK);
  try {
    await c.until(() => buttons(c, START).length + buttons(c, STOP).length > 0, UI_MS, 'start control');
  } catch {
    const seen = find(c.roots, e => e.tag === 'button').map(e => label(e).replace(/\d+/g, 'N').slice(0, 30)).filter(Boolean);
    return { ok: false, reason: `no start control on the charger sheet; buttons: ${JSON.stringify(seen)}` };
  }
  const start = buttons(c, START)[0];
  if (!start) return { ok: true, already: true };
  if (dryRun) return { ok: true, already: false };
  await c.dispatch(start.events.click, 'click', CLICK);
  try {
    await c.until(() => buttons(c, START).length === 0, UI_MS, 'start to take effect');
  } catch {
    return { ok: false, reason: `start control still showing ${UI_MS / 1000}s after pressing it` };
  }
  return { ok: true, already: false };
}
