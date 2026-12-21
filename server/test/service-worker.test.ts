import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../../web/public/sw.js", import.meta.url), "utf8");

/** Loads sw.js with a fake cache whose writes finish only when `release` is called. */
function loadWorker(fetchImpl: () => Promise<Response>) {
  let release: () => void = () => undefined;
  const written = new Promise<void>((resolve) => { release = resolve; });
  const stored = new Map<string, Response>();
  const handlers = new Map<string, (event: unknown) => void>();
  const cache = {
    async put(request: Request, response: Response) {
      await written;
      stored.set(request.url, response);
    },
  };
  runInNewContext(source, {
    self: { location: { origin: "http://corral.test" }, addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn) },
    caches: { open: async () => cache, match: async (request: Request) => stored.get(request.url)?.clone() },
    fetch: fetchImpl,
    AbortController, Headers, Response, URL, setTimeout, clearTimeout,
  });
  const get = (path: string) => {
    let response: Promise<Response> | undefined;
    const background: Promise<unknown>[] = [];
    handlers.get("fetch")!({
      request: new Request(`http://corral.test${path}`),
      respondWith: (value: Promise<Response>) => { response = value; },
      waitUntil: (value: Promise<unknown>) => { background.push(value); },
    });
    return { response: response!, background };
  };
  return { get, release };
}

test("an API answer is not held back by the offline cache write", async () => {
  const worker = loadWorker(async () => new Response("[1]"));
  const { response, background } = worker.get("/api/tasks");
  const winner = await Promise.race([response, new Promise<"held">((resolve) => setTimeout(() => resolve("held"), 200))]);
  assert.notEqual(winner, "held", "the page waited for the cache write");
  assert.equal(await (winner as Response).text(), "[1]");
  assert.equal(background.length, 1, "the write must keep the worker alive until it is done");
  worker.release();
  await Promise.all(background);
});

test("the background write still serves the next offline read", async () => {
  let online = true;
  const worker = loadWorker(async () => {
    if (!online) throw new TypeError("network down");
    return new Response("[1]");
  });
  worker.release();
  const first = worker.get("/api/tasks");
  await first.response;
  await Promise.all(first.background);
  online = false;
  const offline = await worker.get("/api/tasks").response;
  assert.equal(offline.headers.get("X-Corral-Cache"), "hit");
  assert.equal(await offline.text(), "[1]");
});
