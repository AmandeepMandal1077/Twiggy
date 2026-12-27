import assert from "node:assert/strict";
import test from "node:test";
import { createSerialQueue } from "../src/lib/serial-queue";

test("serial queue runs async tasks in enqueue order even when an earlier task rejects", async () => {
  const enqueue = createSerialQueue();
  const order: string[] = [];
  const slow = enqueue(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push("first");
    return 1;
  });
  const failing = enqueue(async () => {
    order.push("second");
    throw new Error("boom");
  });
  const fast = enqueue(async () => {
    order.push("third");
    return 3;
  });
  assert.equal(await slow, 1);
  await assert.rejects(failing, /boom/);
  assert.equal(await fast, 3);
  assert.deepEqual(order, ["first", "second", "third"]);
});
