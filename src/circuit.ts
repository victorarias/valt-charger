// A headless Blazor Server client: one circuit over SignalR (blazorpack),
// answering the server's JS interop calls the way a browser would.
import { Encoder, Decoder } from '@msgpack/msgpack';
import { Tree, type Comp } from './renderbatch.ts';

export interface Socket {
  send(data: Uint8Array | string): void;
  close(): void;
  onmessage: (data: Uint8Array) => void;
  onclose: (reason: string) => void;
}
export type OpenSocket = (url: string, headers: Record<string, string>) => Promise<Socket>;

export class Cookies {
  jar = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
    }
  }
  header() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
}

export async function get(url: string, cookies: Cookies, init: RequestInit = {}): Promise<{ url: string; res: Response }> {
  for (let i = 0; i < 10; i++) {
    const res = await fetch(url, { ...init, redirect: 'manual', headers: { ...(init.headers as any), cookie: cookies.header() } });
    cookies.take(res);
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) { url = new URL(loc, url).href.replace(/^http:/, 'https:'); init = {}; continue; }
    return { url, res };
  }
  throw new Error('too many redirects');
}

// One encoder and decoder for all messages: building them per message was most of a poll's CPU.
const encoder = new Encoder();
const decoder = new Decoder();

function frame(msg: unknown[]): Uint8Array {
  const body = encoder.encode(msg);
  const len: number[] = [];
  let n = body.length;
  do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; len.push(b); } while (n);
  const out = new Uint8Array(len.length + body.length);
  out.set(len); out.set(body, len.length);
  return out;
}

function* unframe(buf: Uint8Array): Generator<any[]> {
  let o = 0;
  while (o < buf.length) {
    let len = 0, shift = 0, b: number;
    do { b = buf[o++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    yield decoder.decode(buf.subarray(o, o + len)) as any[];
    o += len;
  }
}

const RECT = { x: 0, y: 0, width: 1280, height: 720, top: 0, right: 1280, bottom: 720, left: 0, scrollY: 0, scrollX: 0, windowHeight: 720, windowWidth: 1280 };

export class Circuit {
  tree = new Tree();
  roots: Comp[] = [];
  navigations: { uri: string; options: unknown }[] = [];
  log: string[] = [];
  private sock!: Socket;
  private handshaken = false;
  private nextInvocation = 0;
  private nextCall = 0;
  private nextJsObject = 1;
  private rendererObject = 1;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private watchers = new Set<() => void>();
  private closed: string | null = null;

  base: string; cookies: Cookies; open: OpenSocket;
  constructor(base: string, cookies: Cookies, open: OpenSocket) { this.base = base; this.cookies = cookies; this.open = open; }

  // Load a page, start a circuit for its server components and wait until they rendered.
  async start(path: string, timeoutMs = 30_000) {
    const { url, res } = await get(this.base + path, this.cookies);
    const html = await res.text();
    const markers = [...html.matchAll(/<!--Blazor:(\{.*?\})-->/g)].map(m => JSON.parse(m[1])).filter(m => m.type === 'server' && m.descriptor);
    const state = html.match(/<!--Blazor-Server-Component-State:(.*?)-->/s)?.[1] ?? '';
    if (!markers.length) throw new Error(`no Blazor server components on ${url}`);

    const neg = await get(this.base + '/_blazor/negotiate?negotiateVersion=1', this.cookies, { method: 'POST' });
    const { connectionToken } = await neg.res.json() as any;
    this.sock = await this.open(this.base.replace(/^http/, 'ws') + '/_blazor?id=' + encodeURIComponent(connectionToken), { cookie: this.cookies.header() });
    this.sock.onmessage = d => {
      try { this.onMessage(d); } catch (e) { this.closed = 'client error: ' + (e instanceof Error ? e.message : String(e)); this.sock.close(); this.notify(); }
    };
    this.sock.onclose = r => { this.closed = r; this.notify(); };
    this.sock.send('{"protocol":"blazorpack","version":1}\x1e');

    await this.invoke('StartCircuit', [this.base + '/', url, '[]', state], timeoutMs);
    const operations = markers.map((marker, i) => ({ type: 'add', ssrComponentId: i + 1, marker: { ...marker, uniqueId: i } }));
    let done = false;
    this.onTarget['JS.EndUpdateRootComponents'] = () => { done = true; };
    this.send(null, 'UpdateRootComponents', [JSON.stringify({ batchId: 1, operations }), state]);
    await this.until(() => done, timeoutMs, 'root components');
    return url;
  }

  // Dispatch a DOM event to an element's .NET handler and wait for it to finish.
  async dispatch(handlerId: number, eventName: string, eventArgs: object, fieldInfo?: { componentId: number; fieldValue: string | boolean }, timeoutMs = 30_000) {
    const callId = String(++this.nextCall);
    const args = JSON.stringify([{ eventHandlerId: handlerId, eventName, eventFieldInfo: fieldInfo ?? null }, eventArgs]);
    const result = new Promise((resolve, reject) => this.pending.set('call:' + callId, { resolve, reject }));
    this.send(null, 'BeginInvokeDotNetFromJS', [callId, null, 'DispatchEventAsync', this.rendererObject, args]);
    return this.withTimeout(result, timeoutMs, 'event ' + eventName);
  }

  async until(pred: () => boolean, timeoutMs: number, what: string) {
    if (pred()) return;
    await this.withTimeout(new Promise<void>(resolve => {
      const w = () => { if (pred()) { this.watchers.delete(w); resolve(); } };
      this.watchers.add(w);
    }), timeoutMs, what);
  }

  ping() { this.sock.send(frame([6])); }
  close() { this.sock?.close(); }

  private onTarget: Record<string, (args: any[]) => void> = {};

  private withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let t: any;
    const closed = new Promise<never>((_, reject) => {
      const w = () => { if (this.closed !== null) reject(new Error(`circuit closed (${this.closed}) waiting for ${what}`)); };
      this.watchers.add(w); w();
    });
    return Promise.race([p, closed, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms); })]).finally(() => clearTimeout(t));
  }

  private invoke(target: string, args: unknown[], timeoutMs: number) {
    const id = String(this.nextInvocation++);
    const p = new Promise((resolve, reject) => this.pending.set('inv:' + id, { resolve, reject }));
    this.send(id, target, args);
    return this.withTimeout(p, timeoutMs, target);
  }

  private send(id: string | null, target: string, args: unknown[]) { this.sock.send(frame([1, {}, id, target, args])); }

  private notify() { for (const w of [...this.watchers]) w(); }

  private onMessage(data: Uint8Array) {
    if (!this.handshaken) {
      // Handshake reply is JSON terminated by 0x1e.
      const end = data.indexOf(0x1e);
      const reply = JSON.parse(new TextDecoder().decode(data.subarray(0, end)));
      if (reply.error) throw new Error('handshake: ' + reply.error);
      this.handshaken = true;
      data = data.subarray(end + 1);
    }
    for (const msg of unframe(data)) this.handle(msg);
    this.notify();
  }

  private handle(msg: any[]) {
    switch (msg[0]) {
      case 1: return this.invocation(msg[3], msg[4]);
      case 3: { // completion: [3, headers, id, resultKind, result-or-error]
        const p = this.pending.get('inv:' + msg[2]);
        this.pending.delete('inv:' + msg[2]);
        if (msg[3] === 1) p?.reject(new Error(String(msg[4]))); else p?.resolve(msg[4]);
        return;
      }
      case 6: return;
      case 7: this.closed = 'server closed: ' + (msg[2] ?? ''); return;
    }
  }

  private invocation(target: string, args: any[]) {
    switch (target) {
      case 'JS.AttachComponent': this.roots.push(this.tree.attachRoot(args[0])); break;
      case 'JS.RenderBatch': {
        let error: string | null = null;
        try { this.tree.apply(args[1]); } catch (e) { error = String(e); this.log.push('render: ' + error); }
        this.send(null, 'OnRenderCompleted', [args[0], error]);
        break;
      }
      case 'JS.BeginInvokeJS': {
        const [handle, identifier, argsJson, resultType] = args;
        const result = this.js(identifier, JSON.parse(argsJson || '[]'), resultType);
        if (handle) this.send(null, 'EndInvokeJSFromDotNet', [handle, true, JSON.stringify([handle, true, result])]);
        break;
      }
      case 'JS.EndInvokeDotNet': {
        const [callId, ok, json] = args;
        const p = this.pending.get('call:' + callId);
        this.pending.delete('call:' + callId);
        if (ok) p?.resolve(json ? JSON.parse(json) : null); else p?.reject(new Error(String(json)));
        break;
      }
      case 'JS.Error': this.log.push('server error: ' + args[0]); break;
      default: this.log.push('unhandled ' + target);
    }
    this.onTarget[target]?.(args);
  }

  // The browser-side answers the app needs. Anything else gets null.
  private js(identifier: string, args: any[], resultType: number): unknown {
    if (identifier === 'Blazor._internal.attachWebRendererInterop') this.rendererObject = args[1]?.__dotNetObject ?? 1;
    if (identifier === 'Blazor._internal.navigationManager.navigateTo') this.navigations.push({ uri: args[0], options: args[1] });
    if (resultType === 1) return { __jsObjectId: this.nextJsObject++ };
    switch (identifier) {
      case 'window.hasOwnProperty': return true;
      case 'mudpopoverHelper.countProviders': return 0;
      case 'mudElementRef.getBoundingClientRect': return RECT;
      case 'mudResizeListener.getBrowserWindowSize': return { height: 720, width: 1280 };
      case 'isNative': return false;
    }
    this.log.push('js ' + identifier);
    return null;
  }
}
