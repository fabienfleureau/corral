import { test } from "node:test";
import assert from "node:assert/strict";

const { cachedModels } = await import("../omnigent.ts");
const model = { id: "m", label: "M", reasoning: [] };

test("concurrent and later callers share one CLI run", async () => {
  let runs = 0;
  const models = cachedModels(async () => { runs++; return [model]; });
  assert.deepEqual(await Promise.all([models(), models()]), [[model], [model]]);
  await models();
  assert.equal(runs, 1);
});

test("an expired catalog is read again", async () => {
  let runs = 0;
  const models = cachedModels(async () => { runs++; return [model]; }, 0);
  await models();
  await models();
  assert.equal(runs, 2);
});

test("an empty catalog is not kept", async () => {
  let runs = 0;
  const models = cachedModels(async () => (runs++ === 0 ? [] : [model]));
  assert.deepEqual(await models(), []);
  assert.deepEqual(await models(), [model]);
});
