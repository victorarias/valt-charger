import type { OpenSocket, Socket } from './circuit.ts';

// Outbound WebSocket from a Worker: a fetch with an Upgrade header.
export const openWorkerSocket: OpenSocket = async (url, headers) => {
  const res = await fetch(url.replace(/^ws/, 'http'), { headers: { ...headers, upgrade: 'websocket' } });
  const ws = res.webSocket;
  if (!ws) throw new Error(`websocket upgrade refused: HTTP ${res.status}`);
  ws.accept();
  const s: Socket = { send: d => ws.send(d), close: () => { try { ws.close(1000); } catch {} }, onmessage: () => {}, onclose: () => {} };
  // Binary frames can arrive as Blob, which reads asynchronously; chain reads to keep frame order.
  let queue = Promise.resolve();
  const bytes = async (d: unknown) =>
    typeof d === 'string' ? new TextEncoder().encode(d)
    : d instanceof ArrayBuffer ? new Uint8Array(d)
    : new Uint8Array(await (d as Blob).arrayBuffer());
  ws.addEventListener('message', ev => { queue = queue.then(async () => s.onmessage(await bytes(ev.data))); });
  ws.addEventListener('close', ev => { queue = queue.then(() => s.onclose(`${ev.code} ${ev.reason}`)); });
  return s;
};
