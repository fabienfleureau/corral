import { test } from "node:test";
import assert from "node:assert/strict";

const clientPath = "../../web/src/api.ts";
const { subscribeEvents } = await import(clientPath);

class FakeSource extends EventTarget {
  static readonly CLOSED = 2;
  static all: FakeSource[] = [];
  readyState = 0;
  constructor() { super(); FakeSource.all.push(this); }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  fail(closed = false) { this.readyState = closed ? 2 : 0; this.dispatchEvent(new Event("error")); }
  close() { this.readyState = 2; }
}

function withSource(run: () => Promise<void> | void) {
  return async () => {
    const original = globalThis.EventSource;
    FakeSource.all = [];
    globalThis.EventSource = FakeSource as never;
    try { await run(); } finally { globalThis.EventSource = original; }
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the first connection is not a reconnection", withSource(() => {
  let reconnects = 0;
  const stop = subscribeEvents(() => undefined, () => reconnects++, 5);
  FakeSource.all[0].open();
  assert.equal(reconnects, 0);
  stop();
}));

test("a stream that comes back asks for one refresh", withSource(() => {
  let reconnects = 0;
  const stop = subscribeEvents(() => undefined, () => reconnects++, 5);
  const [source] = FakeSource.all;
  source.open();
  source.fail();
  source.fail();
  source.open();
  assert.equal(reconnects, 1);
  assert.equal(FakeSource.all.length, 1, "the browser retries this one by itself");
  stop();
}));

test("a stream the browser gave up on is opened again and still delivers", withSource(async () => {
  let reconnects = 0;
  const events: unknown[] = [];
  const stop = subscribeEvents((event: unknown) => events.push(event), () => reconnects++, 5);
  FakeSource.all[0].open();
  FakeSource.all[0].fail(true);
  await wait(30);
  assert.equal(FakeSource.all.length, 2);
  FakeSource.all[1].open();
  FakeSource.all[1].dispatchEvent(new Event("pulls.updated"));
  assert.equal(reconnects, 1);
  assert.deepEqual(events, [{ type: "pulls.updated" }]);
  stop();
}));

test("unsubscribing cancels a pending reopen", withSource(async () => {
  const stop = subscribeEvents(() => undefined, undefined, 5);
  FakeSource.all[0].fail(true);
  stop();
  await wait(30);
  assert.equal(FakeSource.all.length, 1);
}));
