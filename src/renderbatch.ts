// Applies Blazor Server render batches to a minimal logical tree, mirroring
// Blazor's BrowserRenderer (applyEdits / insertFrame) without a DOM.

export type Parent = Elem | Comp;
export interface Elem { kind: 'el'; tag: string; attrs: Record<string, string>; events: Record<string, number>; children: Node[]; parent?: Parent; componentId: number }
export interface Text { kind: 'text'; text: string; parent?: Parent }
export interface Markup { kind: 'markup'; html: string; parent?: Parent }
export interface Comp { kind: 'comp'; componentId: number; children: Node[]; parent?: Parent }
export type Node = Elem | Text | Markup | Comp;

const Edit = { Prepend: 1, Remove: 2, SetAttr: 3, RemoveAttr: 4, UpdateText: 5, StepIn: 6, StepOut: 7, UpdateMarkup: 8, PermEntry: 9, PermEnd: 10 } as const;
const Frame = { Element: 1, Text: 2, Attribute: 3, Component: 4, Region: 5, ElementRef: 6, Markup: 8 } as const;
const FRAME = 20, EDIT = 16;
const utf8 = new TextDecoder();

class Batch {
  u8: Uint8Array; dv: DataView; strings: number;
  constructor(u8: Uint8Array) {
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.strings = this.i32(u8.length - 4);
  }
  i32(p: number) { return this.dv.getInt32(p, true); }
  u64(p: number) { return this.dv.getUint32(p, true) + this.dv.getUint32(p + 4, true) * 2 ** 32; }
  str(p: number): string | null {
    const index = this.i32(p);
    if (index === -1) return null;
    let pos = this.i32(this.strings + index * 4), len = 0, shift = 0, b: number;
    do { b = this.u8[pos++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    return utf8.decode(this.u8.subarray(pos, pos + len));
  }
  tail(n: number) { return this.i32(this.u8.length - n); }
}

export class Tree {
  comps = new Map<number, Comp>();

  attachRoot(componentId: number): Comp {
    const c: Comp = { kind: 'comp', componentId, children: [] };
    this.comps.set(componentId, c);
    return c;
  }

  apply(data: Uint8Array) {
    const b = new Batch(data);
    const updated = b.tail(20), frames = b.tail(16) + 4, disposed = b.tail(12);
    const n = b.i32(updated);
    for (let i = 0; i < n; i++) {
      const diff = b.i32(updated + 4 + i * 4);
      const componentId = b.i32(diff);
      const comp = this.comps.get(componentId);
      if (!comp) throw new Error(`render batch for unknown component ${componentId}`);
      this.applyEdits(b, componentId, comp, diff + 4, frames);
    }
    const nd = b.i32(disposed);
    for (let i = 0; i < nd; i++) this.comps.delete(b.i32(disposed + 4 + i * 4));
  }

  private applyEdits(b: Batch, componentId: number, root: Parent, edits: number, frames: number) {
    let parent: Parent = root, depth = 0, base = 0;
    const perm: [number, number][] = [];
    const count = b.i32(edits);
    for (let i = 0; i < count; i++) {
      const e = edits + 4 + i * EDIT;
      const type = b.i32(e), sibling = b.i32(e + 4);
      const at = base + sibling;
      switch (type) {
        case Edit.Prepend: {
          const index = b.i32(e + 8);
          this.insertFrame(b, componentId, parent, at, frames, index);
          break;
        }
        case Edit.Remove: remove(parent, at); break;
        case Edit.SetAttr: this.applyAttr(b, parent.children[at] as Elem, frames + b.i32(e + 8) * FRAME); break;
        case Edit.RemoveAttr: {
          const el = parent.children[at] as Elem, name = b.str(e + 12)!;
          delete el.attrs[name];
          delete el.events[name.replace(/^on/, '')];
          break;
        }
        case Edit.UpdateText: (parent.children[at] as Text).text = b.str(frames + b.i32(e + 8) * FRAME + 4) ?? ''; break;
        case Edit.UpdateMarkup: {
          remove(parent, at);
          insert(parent, at, { kind: 'markup', html: b.str(frames + b.i32(e + 8) * FRAME + 4) ?? '' });
          break;
        }
        case Edit.StepIn: parent = parent.children[at] as Parent; depth++; base = 0; break;
        case Edit.StepOut: parent = parent.parent!; depth--; base = 0; break;
        case Edit.PermEntry: perm.push([at, base + b.i32(e + 8)]); break;
        case Edit.PermEnd: {
          const cur = parent.children.slice();
          for (const [from, to] of perm) parent.children[to] = cur[from];
          perm.length = 0;
          break;
        }
        default: throw new Error(`unknown edit type ${type}`);
      }
    }
  }

  // Returns how many logical children it inserted (regions flatten).
  private insertFrame(b: Batch, componentId: number, parent: Parent, at: number, frames: number, index: number): number {
    const f = frames + index * FRAME;
    switch (b.i32(f)) {
      case Frame.Element: {
        const el: Elem = { kind: 'el', tag: b.str(f + 8)!, attrs: {}, events: {}, children: [], componentId };
        insert(parent, at, el);
        const end = index + b.i32(f + 4);
        for (let d = index + 1; d < end; d++) {
          const df = frames + d * FRAME;
          if (b.i32(df) === Frame.Attribute) { this.applyAttr(b, el, df); continue; }
          this.insertRange(b, componentId, el, 0, frames, d, end);
          break;
        }
        return 1;
      }
      case Frame.Text: insert(parent, at, { kind: 'text', text: b.str(f + 4) ?? '' }); return 1;
      case Frame.Markup: insert(parent, at, { kind: 'markup', html: b.str(f + 4) ?? '' }); return 1;
      case Frame.Component: {
        const c: Comp = { kind: 'comp', componentId: b.i32(f + 8), children: [] };
        this.comps.set(c.componentId, c);
        insert(parent, at, c);
        return 1;
      }
      case Frame.Region: return this.insertRange(b, componentId, parent, at, frames, index + 1, index + b.i32(f + 4));
      case Frame.Attribute: throw new Error('attribute frame outside an element');
      default: return 0; // element/component reference captures, named events
    }
  }

  private insertRange(b: Batch, componentId: number, parent: Parent, at: number, frames: number, start: number, end: number) {
    const first = at;
    for (let i = start; i < end; i++) {
      at += this.insertFrame(b, componentId, parent, at, frames, i);
      const sub = b.i32(frames + i * FRAME + 4);
      const type = b.i32(frames + i * FRAME);
      if ((type === Frame.Element || type === Frame.Component || type === Frame.Region) && sub > 1) i += sub - 1;
    }
    return at - first;
  }

  private applyAttr(b: Batch, el: Elem, f: number) {
    const name = b.str(f + 4)!;
    const handler = b.u64(f + 12);
    if (handler) el.events[name.replace(/^on/, '')] = handler;
    else el.attrs[name] = b.str(f + 8) ?? '';
  }
}

function insert(parent: Parent, at: number, node: Node) { node.parent = parent; parent.children.splice(at, 0, node); }
function remove(parent: Parent, at: number) { parent.children.splice(at, 1); }

// ---- queries over the tree ----

export function* walk(n: Node): Generator<Node> {
  yield n;
  if (n.kind === 'el' || n.kind === 'comp') for (const c of n.children) yield* walk(c);
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const decode = (s: string) => s.replace(/&(#?\w+);/g, (m, e) => entities[e] ?? (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : m));

// Visible text pieces, one per text node or markup fragment, trimmed and non-empty.
export function texts(n: Node): string[] {
  const out: string[] = [];
  for (const x of walk(n)) {
    const t = x.kind === 'text' ? x.text : x.kind === 'markup' ? decode(x.html.replace(/<[^>]*>/g, '\n')) : '';
    for (const line of t.split('\n')) if (line.trim()) out.push(line.trim());
  }
  return out;
}

export function find(roots: Iterable<Node>, pred: (e: Elem) => boolean): Elem[] {
  const out: Elem[] = [];
  for (const r of roots) for (const x of walk(r)) if (x.kind === 'el' && pred(x)) out.push(x);
  return out;
}

export const hasClass = (e: Elem, c: string) => (e.attrs.class ?? '').split(/\s+/).includes(c);
