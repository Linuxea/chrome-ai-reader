import { vi, describe, it, expect } from 'vitest';

vi.mock('@/panel/lib/tts-controller', () => ({ stopAllTTS: vi.fn() }));
const { store } = vi.hoisted(() => {
  const store = { sync: {}, session: {}, local: {} };
  function createStorageArea(storeKey: string) {
    return {
      get(keys: unknown, cb?: (r: unknown) => void) {
        const result: Record<string, unknown> = {};
        const keyList = Array.isArray(keys) ? keys : [keys];
        keyList.forEach(k => { if (store[storeKey][k as string] !== undefined) result[k as string] = store[storeKey][k as string]; });
        if (cb) { cb(result); return; }
        return Promise.resolve(result);
      },
      set(items: Record<string, unknown>, cb?: () => void) {
        Object.entries(items).forEach(([k, v]) => { store[storeKey][k] = v; });
        if (cb) { cb(); return; }
        return Promise.resolve();
      },
      remove(keys: unknown, cb?: () => void) {
        (Array.isArray(keys) ? keys : [keys]).forEach(k => delete store[storeKey][k as string]);
        if (cb) { cb(); return; }
        return Promise.resolve();
      },
    };
  }
  const chrome = {
    storage: {
      sync: createStorageArea('sync'),
      session: createStorageArea('session'),
      local: createStorageArea('local'),
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(() => Promise.resolve([{ id: 42 }])),
      sendMessage: vi.fn(() => Promise.resolve({ success: true })),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    runtime: {
      connect: vi.fn(() => ({
        name: 'ai-chat',
        postMessage: vi.fn(),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
        disconnect: vi.fn(),
      })),
      sendMessage: vi.fn(() => Promise.resolve({ success: true })),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      openOptionsPage: vi.fn(),
    },
    windows: { getCurrent: vi.fn(() => Promise.resolve({ id: 1 })) },
  };
  (globalThis as Record<string, unknown>).chrome = chrome;
  return { store };
});

import { OrderedChunkQueue } from '@/panel/lib/podcast-controller';

/** Sink that records appends and enforces one-in-flight, completing only
 *  when the test calls `finish()` (mirrors the sourcebuffer updateend). */
function makeControlledSink() {
  const appended: ArrayBuffer[] = [];
  const sink = {
    append(chunk: ArrayBuffer) {
      if (sink.busy) throw new Error('overlapping append — one in flight only');
      sink.busy = true;
      appended.push(chunk);
    },
    finish() {
      sink.busy = false;
    },
    busy: false,
  };
  return { sink, appended };
}

describe('OrderedChunkQueue — ordered delivery to MSE', () => {
  it('delivers chunks strictly in arrival order, one at a time', () => {
    const { sink, appended } = makeControlledSink();
    const q = new OrderedChunkQueue(sink);
    const a = new ArrayBuffer(1);
    const b = new ArrayBuffer(2);
    const c = new ArrayBuffer(3);

    q.push(a);
    expect(appended).toHaveLength(1); // accepted immediately
    q.push(b);
    q.push(c); // sink busy — must queue, not append
    expect(appended).toHaveLength(1);
    expect(q.length).toBe(2);

    sink.finish();
    q.notifyAppendEnd(); // b goes out
    expect(appended).toHaveLength(2);
    expect(q.length).toBe(1);

    sink.finish();
    q.notifyAppendEnd(); // c goes out
    expect(appended).toHaveLength(3);
    expect(q.length).toBe(0);
    expect(appended[0]).toBe(a);
    expect(appended[1]).toBe(b);
    expect(appended[2]).toBe(c);
  });

  it('holds chunks while the sink cannot accept (pre-sourceopen window) and drains once ready', () => {
    const { sink, appended } = makeControlledSink();
    let ready = false;
    const q = new OrderedChunkQueue(sink, () => ready);

    q.push(new ArrayBuffer(1));
    q.push(new ArrayBuffer(2));
    expect(appended).toHaveLength(0); // nothing lost, nothing sent
    expect(q.length).toBe(2);

    ready = true;
    q.pump();
    expect(appended).toHaveLength(1);

    sink.finish();
    q.notifyAppendEnd();
    expect(appended).toHaveLength(2);
  });

  it('never drops: a burst far larger than the old 50-slot cap is appended whole, in order', () => {
    const { sink, appended } = makeControlledSink();
    const q = new OrderedChunkQueue(sink);
    const chunks = Array.from({ length: 500 }, () => new ArrayBuffer(1));
    // One append in flight, the whole burst behind it — what a single network
    // read looks like once the worker has relayed it as port messages.
    chunks.forEach(c => q.push(c));
    expect(appended).toHaveLength(1);
    expect(q.length).toBe(499);
    expect(q.pending).toEqual(chunks.slice(1));

    for (let i = 1; i < chunks.length; i++) {
      sink.finish();
      q.notifyAppendEnd();
    }
    expect(appended).toEqual(chunks);
    expect(q.length).toBe(0);
    expect(q.idle).toBe(false); // the last chunk is still in flight
    sink.finish();
    q.notifyAppendEnd();
    expect(q.idle).toBe(true);
  });

  it('whenIdle resolves once nothing is queued or in flight — not before', async () => {
    const { sink } = makeControlledSink();
    let ready = false;
    const q = new OrderedChunkQueue(sink, () => ready);
    expect(q.idle).toBe(true);
    await q.whenIdle(); // already idle

    q.push(new ArrayBuffer(1)); // held: the sink cannot accept yet
    expect(q.idle).toBe(false);
    const settled = vi.fn();
    void q.whenIdle().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    ready = true;
    q.pump(); // in flight
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    sink.finish();
    q.notifyAppendEnd();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(q.idle).toBe(true);
  });

  it('a synchronously throwing sink loses that chunk but keeps flowing', () => {
    let calls = 0;
    const q = new OrderedChunkQueue({
      append: () => {
        calls += 1;
        if (calls === 1) throw new Error('appendBuffer quota exceeded');
      },
    });
    const first = new ArrayBuffer(1);
    const second = new ArrayBuffer(2);
    q.push(first); // throws synchronously — dropped
    q.push(second); // queue must continue
    expect(q.appending).toBe(true);
    expect(q.pending).toHaveLength(0);
    q.notifyAppendEnd();
    expect(calls).toBe(2);
  });

  it('a throw does not stall the chunks already queued behind it', () => {
    const accepted: number[] = [];
    let failNext = false;
    const q = new OrderedChunkQueue({
      append: (chunk) => {
        if (failNext) {
          failNext = false;
          throw new Error('appendBuffer failed');
        }
        accepted.push(chunk.byteLength);
      },
    });
    q.push(new ArrayBuffer(1)); // in flight
    q.push(new ArrayBuffer(2));
    q.push(new ArrayBuffer(3)); // queued behind #2

    failNext = true; // #2 is lost when it goes out — #3 must still follow
    q.notifyAppendEnd();
    expect(accepted).toEqual([1, 3]);
    expect(q.pending).toHaveLength(0);
    expect(q.appending).toBe(true);

    q.notifyAppendEnd();
    expect(q.idle).toBe(true);
  });
});
