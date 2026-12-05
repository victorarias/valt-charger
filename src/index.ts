// Starts EV charging on a Vålt charger when a car is plugged in, and tells your phone.
// A cron trigger polls once a minute. One Durable Object keeps the plug-in state, the login cookies
// and the phones subscribed to notifications. The page in public/ subscribes a phone.
import { DurableObject } from 'cloudflare:workers';
import { Cookies, type Circuit } from './circuit.ts';
import { decide, newEpisode, type Episode } from './decide.ts';
import { newVapid, send, type Subscription, type Vapid } from './push.ts';
import { openWorkerSocket } from './socket-worker.ts';
import { openHome, pressStart, status } from './valt.ts';

export interface Env {
  CHARGER: DurableObjectNamespace<Charger>;
  VALT_EMAIL: string;
  VALT_PASSWORD: string;
  DRY_RUN?: string;
  STABILITY_SECONDS?: string;
  UNPLUG_CLEAR_SECONDS?: string;
}

// Running totals since the first poll, printed on every poll line so one `wrangler tail` minute shows the history.
interface Tally { since: string; ok: number; blind: number; killed: number; lastKilled: string | null }
interface State { episode: Episode; cookies: [string, string][]; blindSince: number | null; blindNotified: boolean; lastStatus: string | null; tally?: Tally }
interface Phone extends Subscription { added: string }
interface Lock { failures: number; until: number }
type Result = { ok: true } | { ok: false; error: string };

const START_RETRY_SECONDS = 10 * 60;
const BLIND_NOTIFY_SECONDS = 15 * 60;
// Wrong passwords on the page before it stops checking for an hour: Vålt's own login is the only other way to test one.
const PASSWORD_TRIES = 5;
const TITLE = 'Car charger';

// Status text carries energy and power figures; keep them out of logs and messages.
const mask = (s: string) => s.replace(/\d+/g, 'N');
const firstLine = (e: unknown) => String(e instanceof Error ? e.message : e).split('\n')[0].slice(0, 200);
const newTally = (): Tally => ({ since: new Date().toISOString().slice(0, 16) + 'Z', ok: 0, blind: 0, killed: 0, lastKilled: null });
const showTally = (t: Tally) => `[since ${t.since}: ok ${t.ok}, blind ${t.blind}, killed ${t.killed}${t.lastKilled ? ` (last: ${t.lastKilled})` : ''}]`;

async function samePassword(a: string, b: string) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

const isSubscription = (s: any): s is Subscription =>
  typeof s?.endpoint === 'string' && s.endpoint.startsWith('https://') && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';

export class Charger extends DurableObject<Env> {
  private busy = false;

  async poll(): Promise<string> {
    if (this.busy) return 'busy'; // a start can outlast the one-minute cron
    this.busy = true;
    try { return await this.pollOnce(); } finally { this.busy = false; }
  }

  // A poll the platform ended (CPU or memory limit, crash) cannot count itself; the cron reports it here.
  async recordKilled(reason: string): Promise<string> {
    const st = await this.ctx.storage.get<State>('state');
    if (!st) return 'no state';
    st.tally ??= newTally();
    st.tally.killed++;
    st.tally.lastKilled = `${new Date().toISOString().slice(0, 16)}Z ${reason.slice(0, 80)}`;
    // A poll the platform stopped saw nothing either, so it counts toward the "not readable" notification.
    const now = Date.now() / 1000;
    st.blindSince ??= now;
    if (!st.blindNotified && now - st.blindSince >= BLIND_NOTIFY_SECONDS) {
      st.blindNotified = true;
      await this.notify(`Cloudflare has been stopping the charger checks for ${BLIND_NOTIFY_SECONDS / 60} minutes (${reason.slice(0, 80)}), so plug-ins will not start by themselves.`);
    }
    await this.ctx.storage.put('state', st);
    return showTally(st.tally);
  }

  // ---- phones ----

  async vapidKey(): Promise<string> { return (await this.vapid()).publicKey; }

  async subscribe(password: string, sub: unknown, origin: string): Promise<Result> {
    const lock = (await this.ctx.storage.get<Lock>('lock')) ?? { failures: 0, until: 0 };
    if (Date.now() < lock.until) return { ok: false, error: 'Too many wrong passwords. Try again in an hour.' };
    if (typeof password !== 'string' || !(await samePassword(password, this.env.VALT_PASSWORD))) {
      lock.failures++;
      if (lock.failures >= PASSWORD_TRIES) Object.assign(lock, { failures: 0, until: Date.now() + 3600_000 });
      await this.ctx.storage.put('lock', lock);
      return { ok: false, error: 'That is not the Vålt password this charger uses.' };
    }
    await this.ctx.storage.put('lock', { failures: 0, until: 0 });
    if (!isSubscription(sub)) return { ok: false, error: 'The browser sent an unusable subscription.' };
    // Push requests name this page as their contact; the cron has no request to learn it from.
    await this.ctx.storage.put('origin', origin);
    const phone: Phone = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, added: new Date().toISOString() };
    const status = await send(phone, { title: TITLE, body: 'Notifications are on. You will hear from the charger here.' }, await this.vapid(), origin);
    if (status < 200 || status > 299) return { ok: false, error: `The phone's push service refused the notification (HTTP ${status}).` };
    await this.savePhones([...(await this.phones()).filter(p => p.endpoint !== phone.endpoint), phone]);
    return { ok: true };
  }

  async unsubscribe(endpoint: string): Promise<Result> {
    await this.savePhones((await this.phones()).filter(p => p.endpoint !== endpoint));
    return { ok: true };
  }

  async test(endpoint: string): Promise<Result> {
    const phone = (await this.phones()).find(p => p.endpoint === endpoint);
    if (!phone) return { ok: false, error: 'This phone is not registered any more. Turn notifications off and on again.' };
    const status = await send(phone, { title: TITLE, body: 'Test notification. All good.' }, await this.vapid(), await this.origin());
    return status >= 200 && status <= 299 ? { ok: true } : { ok: false, error: `The phone's push service refused the notification (HTTP ${status}).` };
  }

  private async vapid(): Promise<Vapid> {
    let v = await this.ctx.storage.get<Vapid>('vapid');
    if (!v) { v = await newVapid(); await this.ctx.storage.put('vapid', v); }
    return v;
  }
  private async phones(): Promise<Phone[]> { return (await this.ctx.storage.get<Phone[]>('phones')) ?? []; }
  private async savePhones(p: Phone[]) { await this.ctx.storage.put('phones', p); }
  private async origin(): Promise<string> { return (await this.ctx.storage.get<string>('origin')) ?? 'https://workers.dev'; }

  private async notify(body: string) {
    console.log('notify:', body);
    const phones = await this.phones();
    if (!phones.length) return;
    const [vapid, origin] = await Promise.all([this.vapid(), this.origin()]);
    const statuses = await Promise.all(phones.map(p => send(p, { title: TITLE, body }, vapid, origin).catch(() => 0)));
    const gone = phones.filter((_, i) => statuses[i] === 404 || statuses[i] === 410);
    if (gone.length) await this.savePhones(phones.filter(p => !gone.includes(p)));
    const failed = statuses.filter(s => s !== 404 && s !== 410 && (s < 200 || s > 299));
    if (failed.length || gone.length) console.log('push:', { sent: phones.length, gone: gone.length, failed });
  }

  // ---- the charger ----

  private async pollOnce(): Promise<string> {
    const env = this.env;
    const now = Date.now() / 1000;
    const dryRun = env.DRY_RUN === '1';
    const st: State = (await this.ctx.storage.get<State>('state')) ?? { episode: newEpisode(), cookies: [], blindSince: null, blindNotified: false, lastStatus: null };
    st.tally ??= newTally();
    const cookies = new Cookies();
    cookies.jar = new Map(st.cookies);
    let c: Circuit | undefined;
    try {
      c = await openHome(cookies, openWorkerSocket, env.VALT_EMAIL, env.VALT_PASSWORD);
      const s = status(c);
      if (mask(s) !== st.lastStatus) console.log('status:', mask(s));
      st.lastStatus = mask(s);
      if (st.blindNotified) await this.notify('The charger can be seen again; plug-ins start by themselves again.');
      st.blindSince = null;
      st.blindNotified = false;

      const action = decide(s, st.episode, now, Number(env.STABILITY_SECONDS ?? 120), Number(env.UNPLUG_CLEAR_SECONDS ?? 300));
      if (action === 'start') {
        const r = await pressStart(c, dryRun);
        if (r.ok) {
          st.episode.startAttempted = true;
          if (r.already) console.log('charger sheet offers stop, not start; already charging');
          else await this.notify(dryRun ? 'Car connected. Dry run: found the start button and did not press it.' : `Car connected. Charging started (${mask(status(c))}).`);
        } else {
          console.log('auto-start failed:', r.reason);
          st.episode.nextAttemptAt = now + START_RETRY_SECONDS;
          if (!st.episode.failureNotified) {
            st.episode.failureNotified = true;
            await this.notify(`Car connected, but charging could not be started: ${r.reason}. Trying again every ${START_RETRY_SECONDS / 60} minutes; start it in the Vålt app meanwhile.`);
          }
        }
      } else if (action === 'unplugged') {
        await this.notify('Car unplugged.');
      }
      st.tally.ok++;
      return `${action}${dryRun ? ' (dry run)' : ''}: ${mask(s)} ${showTally(st.tally)}`;
    } catch (e) {
      st.blindSince ??= now;
      console.log('cannot see the charger:', firstLine(e));
      if (!st.blindNotified && now - st.blindSince >= BLIND_NOTIFY_SECONDS) {
        st.blindNotified = true;
        await this.notify(`The charger has not been readable for ${BLIND_NOTIFY_SECONDS / 60} minutes, so plug-ins will not start by themselves: ${firstLine(e)}`);
      }
      st.tally.blind++;
      return `error: ${firstLine(e)} ${showTally(st.tally)}`;
    } finally {
      c?.close();
      st.cookies = [...cookies.jar];
      await this.ctx.storage.put('state', st);
    }
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

export default {
  async scheduled(_event, env, ctx) {
    const charger = () => env.CHARGER.get(env.CHARGER.idFromName('charger'));
    ctx.waitUntil(charger().poll().then(
      r => console.log('poll:', r),
      async e => console.log('poll killed:', firstLine(e), await charger().recordKilled(firstLine(e)).catch(x => 'tally failed: ' + firstLine(x))),
    ));
  },

  // The page itself is a static asset; this answers its API calls.
  async fetch(req, env) {
    const url = new URL(req.url);
    const charger = env.CHARGER.get(env.CHARGER.idFromName('charger'));
    if (req.method === 'GET' && url.pathname === '/api/key') return json({ key: await charger.vapidKey() });
    if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    const body = await req.json<any>().catch(() => ({}));
    let r: Result;
    switch (url.pathname) {
      case '/api/subscribe': r = await charger.subscribe(body.password, body.subscription, url.origin); break;
      case '/api/unsubscribe': r = await charger.unsubscribe(String(body.endpoint)); break;
      case '/api/test': r = await charger.test(String(body.endpoint)); break;
      default: return new Response('Not found', { status: 404 });
    }
    return json(r, r.ok ? 200 : 400);
  },
} satisfies ExportedHandler<Env>;
