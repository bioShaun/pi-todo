import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createExtensionTestHarness, createThemeStub, getHostRoot } from "./harness.mjs";

test("registration: registers todo tool and /todos slash command without interfering with tools", async () => {
  const harness = await createExtensionTestHarness();
  assert.ok(harness.tool, "todo tool should be registered");
  assert.equal(harness.tool.definition.name, "todo");
  assert.equal(harness.tool.definition.executionMode, "sequential");
  assert.ok(harness.tool.definition.promptGuidelines?.length > 0, "guidelines present");
  assert.ok(harness.todosCmd, "/todos command registered");
});

test("sequential ids and five states: set creates sequential ids 1..N and supports pending, in_progress, completed, cancelled, blocked", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries } = harness;
  const { ctx } = createMockContext();

  const res = await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: "Task A", status: "pending" },
      { text: "Task B", status: "in_progress" },
      { text: "Task C", status: "blocked", reason: "waiting for specs" },
      { text: "Task D", status: "completed" },
      { text: "Task E", status: "cancelled" },
    ],
  }, undefined, undefined, ctx);

  assert.equal(res.isError, undefined, "set should succeed: " + JSON.stringify(res));
  assert.equal(customEntries.length, 1, "persisted snapshot");
  const items = customEntries[0].data.items;
  assert.equal(items.length, 5);
  assert.equal(items[0].id, 1);
  assert.equal(items[1].id, 2);
  assert.equal(items[2].id, 3);
  assert.equal(items[3].id, 4);
  assert.equal(items[4].id, 5);
  assert.equal(items[0].status, "pending");
  assert.equal(items[1].status, "in_progress");
  assert.equal(items[2].status, "blocked");
  assert.equal(items[2].reason, "waiting for specs");
  assert.equal(items[3].status, "completed");
  assert.equal(items[4].status, "cancelled");
});

test("cancelled status: keeps ids, renders as closed work, and leaves model context", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, customEntries, sentMessages } = harness;
  const mock = harness.createMockContext();
  const run = (call, params) => tool.definition.execute(call, params, undefined, undefined, mock.ctx);

  await run("cancel-seed", {
    action: "set",
    items: [
      { text: "Keep working", status: "in_progress" },
      { text: "Drop this", status: "pending" },
      { text: "Already done", status: "completed" },
    ],
  });
  assert.equal(customEntries.length, 1);
  assert.equal(sentMessages.length, 1);

  const cancelled = await run("cancel-one", {
    action: "update",
    updates: [{ id: 2, status: "cancelled" }],
  });
  assert.equal(cancelled.isError, undefined);
  assert.equal(cancelled.structuredContent.items[1].id, 2, "cancelling must not renumber ids");
  assert.equal(cancelled.structuredContent.items[1].status, "cancelled");
  assert.equal(customEntries.length, 2, "cancellation is persisted");
  assert.equal(sentMessages.length, 2);
  const listed = await run("cancel-list", { action: "list" });
  assert.match(listed.content[0].text, /\[已取消\]/);

  const context = JSON.parse(sentMessages[1].message.content);
  assert.deepEqual(context.todos.map(item => item.id), [1, 2, 3], "open plans keep the full audit trail");
  assert.equal(context.todos[1].status, "cancelled");
  const widget = mock.getWidgetContent(120);
  assert.match(widget[0], /1\/3 完成 · 1 项取消/);
  assert.match(widget.join("\n"), /⊘ #2\s+Drop this/);

  await run("cancel-all", {
    action: "update",
    updates: [{ id: 1, status: "cancelled" }],
  });
  assert.deepEqual(JSON.parse(sentMessages.at(-1).message.content).todos, [], "all closed work yields an empty context snapshot");

  const restoredMock = harness.createMockContext({
    sessionManager: {
      getBranch: () => [{
        type: "custom",
        customType: "pi-todo-state",
        data: { version: 1, items: [{ id: 1, text: "Dropped", status: "cancelled" }] },
      }],
    },
  });
  await harness.ext.handlers.get("session_start")[0]({ type: "session_start", reason: "resume" }, restoredMock.ctx);
  const restored = await tool.definition.execute("cancel-restore", { action: "list" }, undefined, undefined, restoredMock.ctx);
  assert.equal(restored.structuredContent.items[0].status, "cancelled");
  assert.equal(restoredMock.notifications.some(n => n.type === "warning"), false);
});

test("parallel progress: set and update allow multiple in_progress tasks without dropping active work or breaking single-task flow", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries, sentMessages } = harness;
  const mock = createMockContext();
  const run = (call, params) => tool.definition.execute(call, params, undefined, undefined, mock.ctx);

  // 1. set with multiple in_progress tasks succeeds and preserves IDs 1..N
  const setRes = await run("parallel-set", {
    action: "set",
    items: [
      { text: "Investigate API", status: "in_progress" },
      { text: "Write regression test", status: "in_progress" },
      { text: "Wait on upstream spec", status: "blocked", reason: "Need schema" },
      { text: "Final verification", status: "pending" },
    ],
  });
  assert.equal(setRes.isError, undefined, "setting multiple in_progress tasks must succeed: " + JSON.stringify(setRes));
  assert.deepEqual(
    setRes.structuredContent.items.map(i => [i.id, i.status]),
    [[1, "in_progress"], [2, "in_progress"], [3, "blocked"], [4, "pending"]]
  );
  assert.equal(customEntries.length, 1);
  assert.equal(sentMessages.length, 1);

  // 2. update adding another in_progress task must NOT silently downgrade #1 or #2
  const addActiveRes = await run("parallel-add", {
    action: "update",
    updates: [{ id: 4, status: "in_progress" }],
  });
  assert.equal(addActiveRes.isError, undefined, "adding a parallel in_progress task must succeed");
  assert.deepEqual(
    addActiveRes.structuredContent.items.map(i => [i.id, i.status]),
    [[1, "in_progress"], [2, "in_progress"], [3, "blocked"], [4, "in_progress"]]
  );
  assert.equal(addActiveRes.structuredContent.items[2].reason, "Need schema");

  // 3. unblocking #3 directly into parallel in_progress clears blocked reason while keeping #1, #2, #4
  const unblockParallelRes = await run("parallel-unblock", {
    action: "update",
    updates: [{ id: 3, status: "in_progress" }],
  });
  assert.equal(unblockParallelRes.isError, undefined);
  assert.equal(unblockParallelRes.structuredContent.items[2].status, "in_progress");
  assert.equal(Object.hasOwn(unblockParallelRes.structuredContent.items[2], "reason"), false);
  assert.equal(unblockParallelRes.structuredContent.items.filter(i => i.status === "in_progress").length, 4);

  // 4. invalid batch alongside parallel update rejects atomically without mutating state
  const entriesBeforeFail = customEntries.length;
  const badBatch = await run("parallel-atomic-fail", {
    action: "update",
    updates: [
      { id: 1, status: "completed" },
      { id: 3, status: "blocked" }, // missing reason
    ],
  });
  assert.equal(badBatch.isError, true);
  assert.equal(customEntries.length, entriesBeforeFail);
  assert.deepEqual(
    badBatch.structuredContent.items.map(i => i.status),
    ["in_progress", "in_progress", "in_progress", "in_progress"]
  );

  // 5. partial completion keeps remaining in_progress tasks active and preserves context audit trail
  const partialRes = await run("parallel-partial-complete", {
    action: "update",
    updates: [
      { id: 1, status: "completed" },
      { id: 3, status: "cancelled" },
    ],
  });
  assert.equal(partialRes.isError, undefined);
  assert.deepEqual(
    partialRes.structuredContent.items.map(i => [i.id, i.status]),
    [[1, "completed"], [2, "in_progress"], [3, "cancelled"], [4, "in_progress"]]
  );
  const ctxPayload = JSON.parse(sentMessages.at(-1).message.content);
  assert.equal(ctxPayload.todos.length, 4, "context keeps full audit trail while parallel tasks remain open");

  // 6. completing remaining parallel tasks closes context snapshot to todos: []
  const doneRes = await run("parallel-complete-all", {
    action: "update",
    updates: [
      { id: 2, status: "completed" },
      { id: 4, status: "completed" },
    ],
  });
  assert.equal(doneRes.isError, undefined);
  assert.deepEqual(JSON.parse(sentMessages.at(-1).message.content).todos, []);
});

test("promptGuidelines contract: supports single-task sequential flow and genuine parallel work", async () => {
  const harness = await createExtensionTestHarness();
  const guidelines = harness.tool.definition.promptGuidelines || [];
  const joined = guidelines.join("\n");
  assert.doesNotMatch(joined, /at most one task in_progress/i, "promptGuidelines must not prohibit parallel in_progress tasks");
  assert.match(joined, /parallel/i, "promptGuidelines must clarify parallel in_progress usage");
  assert.match(joined, /sequential|single/i, "promptGuidelines must preserve single-task sequential guidance");
  assert.match(joined, /blocked requires a reason/i);
});

test("batch transition and blocked reason lifecycle", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries } = harness;
  const { ctx } = createMockContext();

  // Initial set
  await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: "Task 1", status: "in_progress" },
      { text: "Task 2", status: "pending" },
      { text: "Task 3", status: "blocked", reason: "blocked by Task 1" },
    ],
  }, undefined, undefined, ctx);

  // Batch update: Task 1 -> completed, Task 2 -> in_progress, Task 3 -> pending (clear reason)
  const res = await tool.definition.execute("call-2", {
    action: "update",
    updates: [
      { id: 1, status: "completed" },
      { id: 2, status: "in_progress" },
      { id: 3, status: "pending" },
    ],
  }, undefined, undefined, ctx);

  assert.equal(res.isError, undefined, "batch update should succeed: " + JSON.stringify(res));
  const latestItems = customEntries[customEntries.length - 1].data.items;
  assert.equal(latestItems[0].status, "completed");
  assert.equal(latestItems[1].status, "in_progress");
  assert.equal(latestItems[2].status, "pending");
  assert.equal(latestItems[2].reason, undefined, "stale reason cleared when leaving blocked");

  // Setting blocked without reason should fail
  const badRes = await tool.definition.execute("call-3", {
    action: "update",
    updates: [{ id: 2, status: "blocked" }], // no reason!
  }, undefined, undefined, ctx);
  assert.equal(badRes.isError, true, "blocked without reason must fail");
});

test("invalid operations atomic: batch failure leaves state unchanged", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries } = harness;
  const { ctx } = createMockContext();

  await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: "Task 1", status: "pending" }],
  }, undefined, undefined, ctx);

  const entriesBefore = customEntries.length;

  // Batch with 1 valid update and 1 invalid update (unknown id 99)
  const res = await tool.definition.execute("call-2", {
    action: "update",
    updates: [
      { id: 1, status: "in_progress" },
      { id: 99, status: "completed" },
    ],
  }, undefined, undefined, ctx);

  assert.equal(res.isError, true, "batch with unknown id should fail");
  assert.equal(customEntries.length, entriesBefore, "no persistence on invalid batch");

  // Verify list still has Task 1 as pending
  const listRes = await tool.definition.execute("call-3", { action: "list" }, undefined, undefined, ctx);
  assert.match(listRes.content[0].text, /pending|待办/i);
  assert.doesNotMatch(listRes.content[0].text, /in_progress|进行中/i);
});

test("batch validation aggregates independent errors for set and update", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, customEntries, sentMessages } = harness;
  const { ctx } = harness.createMockContext();
  const run = (call, params) => tool.definition.execute(call, params, undefined, undefined, ctx);

  await run("aggregate-seed", {
    action: "set",
    items: [{ text: "Task A", status: "pending" }, { text: "Task B", status: "pending" }],
  });
  assert.equal(customEntries.length, 1);
  assert.equal(sentMessages.length, 1);

  const badSet = await run("aggregate-set", {
    action: "set",
    items: [
      { text: "", status: "pending" },
      { text: "Bad status", status: "unknown" },
      { text: "Blocked without reason", status: "blocked" },
    ],
  });
  assert.equal(badSet.isError, true);
  assert.equal(badSet.structuredContent.errors.length, 3, "all independent set errors are returned");
  assert.match(badSet.structuredContent.error, /3 errors/);
  assert.match(badSet.structuredContent.error, /Item 1: Task text cannot be blank/);
  assert.match(badSet.structuredContent.error, /Item 2 has invalid status/);
  assert.match(badSet.structuredContent.error, /Item 3: Blocked status requires a reason/);
  assert.deepEqual(badSet.structuredContent.items.map(item => item.text), ["Task A", "Task B"]);
  assert.equal(customEntries.length, 1, "invalid set must not persist");

  const badUpdate = await run("aggregate-update", {
    action: "update",
    updates: [
      { id: 1, text: "" },
      { id: 2, status: "unknown" },
      { id: 99, status: "completed" },
    ],
  });
  assert.equal(badUpdate.isError, true);
  assert.equal(badUpdate.structuredContent.errors.length, 3, "all independent update errors are returned");
  assert.match(badUpdate.structuredContent.error, /Task 1: Task text cannot be blank/);
  assert.match(badUpdate.structuredContent.error, /Task 2: Invalid status/);
  assert.match(badUpdate.structuredContent.error, /Unknown task id 99/);
  assert.deepEqual(badUpdate.structuredContent.items.map(item => item.text), ["Task A", "Task B"]);
  assert.equal(customEntries.length, 1, "invalid update must not persist");
  assert.equal(sentMessages.length, 1, "invalid update must not append a context message");

  const crossPhaseUpdate = await run("aggregate-cross-phase-update", {
    action: "update",
    updates: [
      { id: -1, status: "completed" },
      { id: 1, text: "Valid text" },
      { id: 1, status: "completed" },
      { id: 2, status: "blocked" },
      { id: 99, status: "completed" },
    ],
  });
  assert.equal(crossPhaseUpdate.isError, true);
  assert.equal(crossPhaseUpdate.structuredContent.errors.length, 4, "envelope and item errors aggregate in one batch");
  assert.match(crossPhaseUpdate.structuredContent.error, /Update at index 0 must include a positive integer id/);
  assert.match(crossPhaseUpdate.structuredContent.error, /Duplicate update for task id 1/);
  assert.match(crossPhaseUpdate.structuredContent.error, /Task 2: Cannot mark blocked without a reason/);
  assert.match(crossPhaseUpdate.structuredContent.error, /Unknown task id 99/);
  assert.equal(customEntries.length, 1);
  assert.equal(sentMessages.length, 1);
});

test("duplicate ids in batch updates are rejected", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const { ctx } = createMockContext();

  await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: "Task 1", status: "pending" }],
  }, undefined, undefined, ctx);

  const res = await tool.definition.execute("call-2", {
    action: "update",
    updates: [
      { id: 1, text: "New A" },
      { id: 1, text: "New B" },
    ],
  }, undefined, undefined, ctx);

  assert.equal(res.isError, true, "duplicate ids in update batch should fail");
});

test("persistence failure leaves state unchanged", async () => {
  const harness = await createExtensionTestHarness({ appendEntryError: "Disk full" });
  const { tool, createMockContext } = harness;
  const { ctx } = createMockContext();

  const res = await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: "Task 1" }],
  }, undefined, undefined, ctx);

  assert.equal(res.isError, true, "persistence error should return error");

  const listRes = await tool.definition.execute("call-2", { action: "list" }, undefined, undefined, ctx);
  assert.doesNotMatch(listRes.content[0].text, /Task 1/);
});

test("no-op mutations do not append state snapshots or context messages", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, customEntries, sentMessages } = harness;
  const { ctx } = harness.createMockContext();
  const run = (call, params) => tool.definition.execute(call, params, undefined, undefined, ctx);

  await run("noop-seed", {
    action: "set",
    items: [
      { text: "Task A", status: "pending" },
      { text: "Task B", status: "blocked", reason: "waiting" },
    ],
  });
  assert.equal(customEntries.length, 1);
  assert.equal(sentMessages.length, 1);

  const sameUpdate = await run("noop-update", {
    action: "update",
    updates: [{ id: 1, status: "pending", text: " Task A " }, { id: 2 }],
  });
  assert.equal(sameUpdate.isError, undefined);
  assert.equal(customEntries.length, 1, "unchanged update must not append a state snapshot");
  assert.equal(sentMessages.length, 1, "unchanged update must not append a context message");

  const sameSet = await run("noop-set", {
    action: "set",
    items: [
      { text: "Task A", status: "pending" },
      { text: "Task B", status: "blocked", reason: "waiting" },
    ],
  });
  assert.equal(sameSet.isError, undefined);
  assert.equal(customEntries.length, 1, "identical set must not append a state snapshot");
  assert.equal(sentMessages.length, 1, "identical set must not append a context message");

  await run("noop-clear", { action: "clear" });
  assert.equal(customEntries.length, 2, "clearing a non-empty plan persists once");
  await run("noop-clear-again", { action: "clear" });
  assert.equal(customEntries.length, 2, "clearing an empty plan is a no-op");
  assert.equal(sentMessages.length, 2, "clearing an empty plan must not append a context message");
});

test("snapshots and history immutable", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries } = harness;
  const { ctx } = createMockContext();

  const rawItems = [{ text: "Original Title", status: "pending" }];
  await tool.definition.execute("call-1", { action: "set", items: rawItems }, undefined, undefined, ctx);

  // Mutate raw items after calling set
  rawItems[0].text = "Mutated Outer Title";

  // Check persisted snapshot
  const snapshotItem = customEntries[0].data.items[0];
  assert.equal(snapshotItem.text, "Original Title", "persisted snapshot is immutable");

  // Mutate snapshot item directly
  snapshotItem.text = "Hacked Snapshot";

  // List should still reflect true state
  const listRes = await tool.definition.execute("call-2", { action: "list" }, undefined, undefined, ctx);
  assert.match(listRes.content[0].text, /Original Title/);
  assert.doesNotMatch(listRes.content[0].text, /Hacked Snapshot/);
});

test("branch restoration: session_start restores branch, empty branch clears state, corrupt snapshot handled safely", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, ext, createMockContext } = harness;

  const sessionStartHandlers = ext.handlers.get("session_start") || [];
  assert.ok(sessionStartHandlers.length > 0, "session_start handler registered");

  // 1. Branch with valid snapshot
  const validBranch = [
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: 1, text: "Branch task", status: "in_progress" }],
      },
    },
  ];

  const mockCtx1 = createMockContext({
    sessionManager: { getBranch: () => validBranch },
  });
  await sessionStartHandlers[0]({}, mockCtx1.ctx);

  const list1 = await tool.definition.execute("call-1", { action: "list" }, undefined, undefined, mockCtx1.ctx);
  assert.match(list1.content[0].text, /Branch task/);

  // 2. Empty branch clears state and hides widget
  const mockCtx2 = createMockContext({
    sessionManager: { getBranch: () => [] },
  });
  await sessionStartHandlers[0]({}, mockCtx2.ctx);
  assert.equal(mockCtx2.getWidgetContent(), undefined, "empty branch clears widget");

  const list2 = await tool.definition.execute("call-2", { action: "list" }, undefined, undefined, mockCtx2.ctx);
  assert.doesNotMatch(list2.content[0].text, /Branch task/);

  // 3. Corrupt latest snapshot warns and empties state
  const corruptBranch = [
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: "bad", text: "" }], // corrupt item
      },
    },
  ];
  const mockCtx3 = createMockContext({
    sessionManager: { getBranch: () => corruptBranch },
  });
  await sessionStartHandlers[0]({}, mockCtx3.ctx);
  assert.ok(
    mockCtx3.notifications.some(n => n.type === "warning"),
    "warning notification triggered for corrupt snapshot"
  );
  assert.equal(mockCtx3.getWidgetContent(), undefined, "corrupt branch safely clears state/widget");
});

test("UI rendering: long plans show at most six tasks, prioritizing active work in id order", async () => {
  const h = await createExtensionTestHarness();
  const mock = h.createMockContext();
  const run = params => h.tool.definition.execute("ui", params, undefined, undefined, mock.ctx);
  await run({ action: "clear" });
  assert.equal(mock.getWidgetContent(), undefined);
  await run({action: "set", items: Array.from({length: 12}, (_, i) => ({text: `Task ${i+1}`, status: "completed"}))});
  let lines = mock.getWidgetContent(120);
  assert.match(lines[0], /12\/12 全部完成/);
  assert.equal(lines.filter(l => /✓/.test(l)).length, 6);
  assert.match(lines[1], /#1  Task 1/);
  assert.match(lines.at(-1), /另有 6 项.*\/todos/);
  await run({action: "update", updates: [{id: 5, status: "blocked", reason: "等待接口"}]});
  lines = mock.getWidgetContent(120);
  assert.match(lines[0], /11\/12 完成 · 1 项受阻/);
  assert.match(lines[5], /✖ #5  Task 5/);
  assert.match(lines[6], /└ 等待接口/);
  assert.equal(lines.filter(l => /#\d+/.test(l)).length, 5);
  await run({action: "update", updates: [
    {id: 12, status: "in_progress"},
    ...[7, 8, 9, 10, 11].map(id => ({id, status: "pending"})),
  ]});
  lines = mock.getWidgetContent(120);
  assert.deepEqual(lines.flatMap(l => [...l.matchAll(/#(\d+)/g)].map(m => Number(m[1]))), [5, 7, 8, 9, 12]);
  assert.match(lines.at(-1), /另有 7 项.*\/todos/);
  const listed = await run({action: "list"});
  assert.equal(listed.structuredContent.items.length, 12);
  await run({action: "set", items: Array.from({length: 6}, (_, i) => ({text: `Short ${i}`}))});
  lines = mock.getWidgetContent(120);
  assert.equal(lines.filter(l => /#\d+/.test(l)).length, 6);
  assert.doesNotMatch(lines.at(-1), /另有/);
});

test("Alt+T and /todos toggle only collapse presentation; updates preserve it and new plans reset it", async () => {
  const h = await createExtensionTestHarness();
  const mock = h.createMockContext();
  const shortcut = h.ext.shortcuts.get("alt+t");
  assert.ok(shortcut, "Alt+T fold shortcut must be registered");
  const run = params => h.tool.definition.execute("ui", params, undefined, undefined, mock.ctx);
  await shortcut.handler(mock.ctx);
  assert.match(mock.notifications.at(-1).msg, /暂无/);
  await run({action:"set",items:[{text:"A",status:"in_progress"},{text:"B",status:"pending"}]});
  const persisted = h.customEntries.length;
  await shortcut.handler(mock.ctx);
  assert.equal(mock.getWidgetContent().length, 1);
  assert.match(mock.getWidgetContent()[0], /▸.*0\/2.*展开/);
  assert.equal(h.customEntries.length, persisted);
  await run({action:"update",updates:[{id:1,status:"completed"},{id:2,status:"blocked",reason:"waiting"}]});
  assert.equal(mock.getWidgetContent().length, 1);
  assert.match(mock.getWidgetContent()[0], /1\/2 完成 · 1 项受阻/);
  await run({action:"list"});
  assert.equal(mock.getWidgetContent().length, 1);
  await run({action:"set",items:[{text:"",status:"pending"}]});
  assert.equal(mock.getWidgetContent().length, 1, "failed set must preserve collapse");
  await h.todosCmd.handler("toggle",mock.ctx);
  assert.ok(mock.getWidgetContent().length > 1);
  await shortcut.handler(mock.ctx);
  await run({action:"set",items:[{text:"New plan",status:"completed"}]});
  assert.ok(mock.getWidgetContent().length > 1, "new completed plan is expanded");
  await shortcut.handler(mock.ctx);
  await h.ext.handlers.get("session_tree")[0]({},mock.ctx);
  assert.ok(mock.getWidgetContent().length > 1, "branch restore starts expanded");
  await shortcut.handler(mock.ctx);
  await h.ext.handlers.get("session_start")[0]({},mock.ctx);
  assert.ok(mock.getWidgetContent().length > 1, "new session starts expanded");
});

test("mouse summary click shares collapse state without changing todos or context", async () => {
  const { Container } = await import(path.join(getHostRoot(), "@earendil-works/pi-tui/dist/tui.js"));
  const h = await createExtensionTestHarness();
  const mock = h.createMockContext();
  const run = params => h.tool.definition.execute("mouse", params, undefined, undefined, mock.ctx);
  await run({ action: "set", items: [{ text: "First" }, { text: "Second" }] });
  const entries = h.customEntries.length;
  const messages = h.sentMessages.length;
  const root = new Container();
  const spacer = { render: () => ["spacer"], invalidate() {} };
  const dispatch = (type, y, button = "left") => {
    root.clear();
    root.addChild(spacer);
    root.addChild(mock.getWidgetComponent());
    const height = root.render(80).length;
    return root.handleMouse({ type, button, x: 3, y, screenX: 3, screenY: y, width: 80, height, shift: false, alt: false, ctrl: false });
  };
  assert.equal(dispatch("press", 1)?.handled, true, "summary press must establish the host click target");
  assert.equal(mock.getWidgetContent().length > 1, true);
  assert.equal(dispatch("release", 1), undefined);
  assert.equal(dispatch("click", 1)?.handled, true);
  assert.equal(mock.getWidgetContent().length, 1);
  assert.equal(dispatch("click", 1)?.handled, true);
  assert.ok(mock.getWidgetContent().length > 1);
  for (const [type, y, button] of [["click", 2, "left"], ["press", 2, "left"], ["press", 1, "right"], ["click", 1, "right"], ["drag", 1, "left"], ["wheel", 1, "none"], ["move", 1, "none"]]) {
    assert.equal(dispatch(type, y, button), undefined, `${type} at ${y} with ${button} must propagate`);
    assert.ok(mock.getWidgetContent().length > 1);
  }
  dispatch("click", 1);
  await h.ext.shortcuts.get("alt+t").handler(mock.ctx);
  assert.ok(mock.getWidgetContent().length > 1);
  await h.todosCmd.handler("toggle", mock.ctx);
  assert.equal(mock.getWidgetContent().length, 1);
  dispatch("click", 1);
  assert.ok(mock.getWidgetContent().length > 1);
  assert.equal(h.customEntries.length, entries);
  assert.equal(h.sentMessages.length, messages);
  assert.deepEqual((await run({ action: "list" })).structuredContent.items.map(item => item.text), ["First", "Second"]);
});

test("host alt-screen press and release synthesize a summary click, but dragging does not", async () => {
  const { Container } = await import(path.join(getHostRoot(), "@earendil-works/pi-tui/dist/tui.js"));
  const { TuiAltScreen } = await import(path.join(getHostRoot(), "@earendil-works/pi-tui/dist/tui-alt-screen.js"));
  const h = await createExtensionTestHarness();
  const mock = h.createMockContext();
  await h.tool.definition.execute("mouse", { action: "set", items: [{ text: "First" }] }, undefined, undefined, mock.ctx);
  const root = new Container();
  const tui = new TuiAltScreen({ columns: 80, rows: 20 });
  tui.requestRender = () => {};
  tui.dispatchMouseToLayout = event => {
    root.clear();
    root.addChild({ render: () => ["spacer"], invalidate() {} });
    root.addChild(mock.getWidgetComponent());
    const height = root.render(80).length;
    return root.handleMouse({ ...event, height });
  };
  const mouse = (button, x, y, release = false) => tui.handleMouseEvent({ button, x, y, release });
  mouse(0, 3, 1);
  mouse(0, 3, 1, true);
  assert.equal(mock.getWidgetContent().length, 1);
  mouse(0, 3, 1);
  mouse(0, 3, 1, true);
  assert.ok(mock.getWidgetContent().length > 1);
  mouse(0, 3, 1);
  mouse(32, 4, 1);
  mouse(0, 4, 1, true);
  assert.ok(mock.getWidgetContent().length > 1);
});

test("sanitization: control characters and newlines stripped, width truncated safely", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const mock = createMockContext();

  await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: "Line 1\nLine 2\r\x1b[31mRed\x1b[0m\tEnd", status: "in_progress" },
    ],
  }, undefined, undefined, mock.ctx);

  const lines = mock.getWidgetContent();
  assert.ok(lines.length >= 2);
  const detail = lines[1];
  assert.doesNotMatch(detail, /[\n\r\x1b]/, "no raw control characters or ANSI leaks in sanitized line");
});

test("/todos details wrap full text, scroll and close without changing the plan", async () => {
  const h = await createExtensionTestHarness();
  const mock = h.createMockContext();
  await h.tool.definition.execute("details", {action:"set",items:[
    {text:"长任务标题需要完整查看".repeat(5),status:"blocked",reason:"等待上游接口恢复".repeat(8)},
    ...Array.from({length:10},(_,i)=>({text:`完成步骤 ${i+1}`,status:"completed"}))
  ]},undefined,undefined,mock.ctx);
  await h.todosCmd.handler("",mock.ctx);
  const detail = mock.getDetails();
  assert.ok(detail.component, "details use a custom wrapping view");
  let lines = detail.component.render(40);
  assert.ok(lines.length <= 20);
  assert.match(lines[0], /10\/11/);
  assert.match(lines.at(-1), /Esc/);
  assert.doesNotMatch(lines.slice(1, -1).join(""), /\.\.\./, "body wraps rather than truncating at a normal width");
  const top = lines.join("\n");
  detail.component.handleInput("\x1b[6~");
  lines = detail.component.render(40);
  assert.notEqual(lines.join("\n"), top, "page down reveals remaining text");
  detail.component.handleInput("\x1b[F");
  assert.match(detail.component.render(40).join("\n"), /完成步骤 10/);
  detail.terminal.rows=8;
  assert.ok(detail.component.render(25).length <= 8, "resize clamps viewport");
  detail.component.handleInput("\x1b[H");
  assert.match(detail.component.render(40).join("\n"), /长任务标题/);
  detail.component.handleInput("\x1b");
  assert.equal(mock.getDetails().closed,true);
  assert.equal(h.customEntries.length,1, "reading details never changes state");
});

test("context handler removed: extension does not register context hook, uses persistent custom messages via sendMessage", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, ext, sentMessages, createMockContext } = harness;
  const mock = createMockContext();

  const contextHandlers = ext.handlers.get("context") || [];
  assert.equal(contextHandlers.length, 0, "context hook must not be registered");

  // 1. With unfinished tasks, tool execution appends persistent custom message
  await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: "Task 1", status: "pending" },
      { text: "Task 2", status: "in_progress" },
    ],
  }, undefined, undefined, mock.ctx);

  assert.equal(sentMessages.length, 1, "exactly one custom message sent");
  assert.equal(sentMessages[0].message.customType, "pi-todo-context");
  assert.equal(sentMessages[0].message.display, false);
  assert.equal(sentMessages[0].options?.triggerTurn, false);
  const parsed1 = JSON.parse(sentMessages[0].message.content);
  assert.equal(parsed1.todos.length, 2);
  assert.equal(parsed1.todos[0].text, "Task 1");

  // 2. When all completed, appends snapshot with empty todos
  await tool.definition.execute("call-2", {
    action: "update",
    updates: [
      { id: 1, status: "completed" },
      { id: 2, status: "completed" },
    ],
  }, undefined, undefined, mock.ctx);

  assert.equal(sentMessages.length, 2);
  const parsed2 = JSON.parse(sentMessages[1].message.content);
  assert.deepEqual(parsed2.todos, [], "todos snapshot is empty array when all tasks are completed");
});

test("regression: {action: 'set'} requires explicit items array and preserves seeded state on malformed inputs", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext, customEntries } = harness;
  const mock = createMockContext();

  // 1. Seed an existing valid task
  const seedRes = await tool.definition.execute("seed-1", {
    action: "set",
    items: [{ text: "Seeded Task", status: "pending" }],
  }, undefined, undefined, mock.ctx);
  assert.equal(seedRes.isError, undefined);
  assert.equal(customEntries.length, 1);

  // Helper to verify state remains exactly the seeded task
  async function assertStatePreserved(callName) {
    assert.equal(customEntries.length, 1, `${callName}: entries count must remain 1`);
    const listRes = await tool.definition.execute("check-" + callName, { action: "list" }, undefined, undefined, mock.ctx);
    assert.match(listRes.content[0].text, /Seeded Task/);
    assert.equal(listRes.structuredContent?.items?.length, 1);
  }

  // 2. {action: 'set'} without items must fail and NOT erase tasks
  const resNoItems = await tool.definition.execute("bad-1", {
    action: "set",
  }, undefined, undefined, mock.ctx);
  assert.equal(resNoItems.isError, true, "set without items array must fail");
  await assertStatePreserved("bad-1");

  // 3. Malformed status: empty string, null, false
  for (const badStatus of ["", null, false, "unknown_status"]) {
    const resBadStatus = await tool.definition.execute("bad-status-" + String(badStatus), {
      action: "set",
      items: [{ text: "New Task", status: badStatus }],
    }, undefined, undefined, mock.ctx);
    assert.equal(resBadStatus.isError, true, `status '${String(badStatus)}' must fail`);
    await assertStatePreserved("bad-status-" + String(badStatus));
  }

  // 4. Malformed reason on nonblocked tasks in 'set'
  for (const badReason of [123, null, "r".repeat(241)]) {
    const resBadReason = await tool.definition.execute("bad-reason-set", {
      action: "set",
      items: [{ text: "Pending Task", status: "pending", reason: badReason }],
    }, undefined, undefined, mock.ctx);
    assert.equal(resBadReason.isError, true, `invalid reason in set must fail: ${typeof badReason}`);
    await assertStatePreserved("bad-reason-set");
  }

  // 5. Malformed reason on 'update'
  for (const badReason of [123, null, "r".repeat(241)]) {
    const resBadReasonUpdate = await tool.definition.execute("bad-reason-update", {
      action: "update",
      updates: [{ id: 1, reason: badReason }],
    }, undefined, undefined, mock.ctx);
    assert.equal(resBadReasonUpdate.isError, true, `invalid reason in update must fail: ${typeof badReason}`);
    await assertStatePreserved("bad-reason-update");
  }
});

test("regression: outputSchema defined and structuredContent returned for success and error", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const mock = createMockContext();

  // outputSchema must be defined on tool definition
  assert.ok(tool.definition.outputSchema, "tool must define outputSchema");
  assert.equal(tool.definition.outputSchema.type, "object");
  assert.ok(tool.definition.outputSchema.properties?.items, "outputSchema has items");
  assert.ok(tool.definition.outputSchema.properties?.errors, "outputSchema has aggregated errors");

  // 1. Success response has matching structuredContent
  const setRes = await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: "Structured Item 1", status: "pending" }],
  }, undefined, undefined, mock.ctx);
  assert.equal(setRes.isError, undefined);
  assert.ok(setRes.structuredContent, "structuredContent must be returned on success");
  assert.equal(setRes.structuredContent.items.length, 1);
  assert.equal(setRes.structuredContent.items[0].id, 1);
  assert.equal(setRes.structuredContent.items[0].text, "Structured Item 1");
  assert.equal(setRes.structuredContent.items[0].status, "pending");

  // 2. Error response has matching structuredContent with error property
  const errRes = await tool.definition.execute("call-2", {
    action: "update",
    updates: [{ id: 999, status: "completed" }],
  }, undefined, undefined, mock.ctx);
  assert.equal(errRes.isError, true);
  assert.ok(errRes.structuredContent, "structuredContent must be returned on error");
  assert.ok(errRes.structuredContent.error, "error string present in structuredContent");
  assert.deepEqual(errRes.structuredContent.errors, ["Unknown task id 999"], "individual errors present");
  assert.equal(errRes.structuredContent.items.length, 1, "items array preserved in structuredContent");
});

test("reported Unicode set payload normalizes reasons in every output", async () => {
  const h = await createExtensionTestHarness();
  const { customEntries, sentMessages } = h;
  const { ctx } = h.createMockContext();
  const res = await h.tool.definition.execute("reported-payload", {
    action: "set", updates: [], items: [
      { reason: "", status: "in_progress", text: "定位 BLAST 工具任务 UnicodeEncodeError 的根因与触发链路" },
      { reason: "", status: "pending", text: "修复编码契约并补充对应回归验证" },
      { reason: "", status: "pending", text: "检查差异、验证结果并提交修复" },
    ],
  }, undefined, undefined, ctx);
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.items.length, 3);
  assert.ok(res.structuredContent.items.every(item => !Object.hasOwn(item, "reason")));
  assert.ok(customEntries.at(-1).data.items.every(item => !Object.hasOwn(item, "reason")));
  assert.ok(JSON.parse(sentMessages.at(-1).message.content).todos.every(item => !Object.hasOwn(item, "reason")));
});

test("nonblocked set and update normalize blank and nonblank reasons", async () => {
  for (const status of [undefined, "pending", "in_progress", "completed"]) {
    for (const reason of ["", " \t ", "valid reason"]) {
      const h = await createExtensionTestHarness();
      const { customEntries, sentMessages } = h;
      const { ctx } = h.createMockContext();
      const items = [{ text: "first", ...(status ? { status } : {}), reason }];
      if (status === "in_progress") items.push({ text: "second", status: "pending", reason });
      const set = await h.tool.definition.execute("table-set", { action: "set", items }, undefined, undefined, ctx);
      assert.equal(set.isError, undefined, `set status=${status} reason=${JSON.stringify(reason)}`);
      assert.ok(set.structuredContent.items.every(item => !Object.hasOwn(item, "reason")));
      assert.ok(customEntries.at(-1).data.items.every(item => !Object.hasOwn(item, "reason")));
      assert.ok(JSON.parse(sentMessages.at(-1).message.content).todos.every(item => !Object.hasOwn(item, "reason")));
      for (const updateStatus of [undefined, status]) {
        const update = await h.tool.definition.execute("table-update", { action: "update", updates: [
          { id: 1, ...(updateStatus ? { status: updateStatus } : {}), reason },
        ] }, undefined, undefined, ctx);
        assert.equal(update.isError, undefined, `update status=${updateStatus} reason=${JSON.stringify(reason)}`);
        assert.ok(update.structuredContent.items.every(item => !Object.hasOwn(item, "reason")));
        assert.ok(customEntries.at(-1).data.items.every(item => !Object.hasOwn(item, "reason")));
        assert.ok(JSON.parse(sentMessages.at(-1).message.content).todos.every(item => !Object.hasOwn(item, "reason")));
      }
    }
  }
});

test("blocked reasons are required, preserved, and atomically validated", async () => {
  const h = await createExtensionTestHarness();
  const { customEntries, sentMessages } = h;
  const { ctx } = h.createMockContext();
  const run = (call, params) => h.tool.definition.execute(call, params, undefined, undefined, ctx);
  const seed = await run("seed", { action: "set", items: [
    { text: "blocked", status: "blocked", reason: "waiting" }, { text: "pending", status: "pending" },
  ] });
  assert.equal(seed.isError, undefined);
  const preserved = await run("preserve", { action: "update", updates: [{ id: 1 }] });
  assert.equal(preserved.structuredContent.items[0].reason, "waiting");
  for (const reason of ["", " \t "]) {
    const badExisting = await run("bad-existing", { action: "update", updates: [{ id: 1, reason }] });
    assert.equal(badExisting.isError, true);
    assert.match(badExisting.structuredContent.error, /blank/i);
    const badSet = await run("bad-set", { action: "set", items: [
      { text: "valid nonblocked", status: "pending", reason: "" }, { text: "invalid", status: "blocked", reason },
    ] });
    assert.equal(badSet.isError, true);
    assert.match(badSet.structuredContent.error, /blank/i);
  }
  for (const reason of [undefined, "", " \t "]) {
    const setItem = { text: "blocked", status: "blocked" };
    if (reason !== undefined) setItem.reason = reason;
    const badSet = await run("missing-blocked-set", { action: "set", items: [setItem] });
    assert.equal(badSet.isError, true);
    assert.match(badSet.structuredContent.error, /reason|blank/i);
    const badTransition = await run("missing-blocked-update", { action: "update", updates: [{ id: 2, status: "blocked", ...(reason === undefined ? {} : { reason }) }] });
    assert.equal(badTransition.isError, true);
    assert.match(badTransition.structuredContent.error, /reason|blank/i);
  }
  const before = await run("before", { action: "list" });
  const entryCount = customEntries.length;
  const sentCount = sentMessages.length;
  const failedBatch = await run("atomic-invalid", { action: "update", updates: [
    { id: 1, status: "completed", reason: "" }, { id: 2, status: "blocked", reason: " " },
  ] });
  assert.equal(failedBatch.isError, true);
  assert.match(failedBatch.structuredContent.error, /blank/i);
  assert.deepEqual(failedBatch.structuredContent.items, before.structuredContent.items);
  assert.equal(customEntries.length, entryCount);
  assert.equal(sentMessages.length, sentCount);
  const cleared = await run("clear-reason", { action: "update", updates: [{ id: 1, status: "pending", reason: "" }] });
  assert.equal(cleared.isError, undefined);
  assert.equal(Object.hasOwn(cleared.structuredContent.items[0], "reason"), false);
});

test("session_start restores normalized nonblocked reasons and rejects invalid blocked reasons", async () => {
  const h = await createExtensionTestHarness();
  const start = h.ext.handlers.get("session_start")[0];
  for (const reason of ["", " \t ", "valid reason"]) {
    const branch = [{ type: "custom", customType: "pi-todo-state", data: { version: 1, items: [
      { id: 1, text: "restored", status: "pending", reason },
    ] } }];
    const mock = h.createMockContext({ sessionManager: { getBranch: () => branch } });
    await start({ type: "session_start", reason: "resume" }, mock.ctx);
    const res = await h.tool.definition.execute("restored", { action: "list" }, undefined, undefined, mock.ctx);
    assert.equal(res.structuredContent.items.length, 1);
    assert.equal(Object.hasOwn(res.structuredContent.items[0], "reason"), false);
    assert.equal(mock.notifications.some(n => n.type === "warning"), false);
  }
  for (const reason of [undefined, "", " \t ", 123, null]) {
    const item = { id: 1, text: "invalid blocked", status: "blocked" };
    if (reason !== undefined) item.reason = reason;
    const branch = [{ type: "custom", customType: "pi-todo-state", data: { version: 1, items: [item] } }];
    const mock = h.createMockContext({ sessionManager: { getBranch: () => branch } });
    await start({ type: "session_start", reason: "resume" }, mock.ctx);
    const res = await h.tool.definition.execute("rejected-restore", { action: "list" }, undefined, undefined, mock.ctx);
    assert.equal(res.structuredContent.items.length, 0);
    const warning = mock.notifications.find(n => n.type === "warning");
    assert.ok(warning, `expected warning for reason=${JSON.stringify(reason)}`);
    if (reason === undefined) {
      assert.match(warning.msg, /missing non-blank reason/i);
    } else if (typeof reason === "string") {
      assert.match(warning.msg, /invalid reason: Blocked reason cannot be blank/i);
    } else {
      assert.match(warning.msg, /invalid reason: Blocked reason must be a string/i);
    }
  }
});

test("regression: widget factory component render(width) handles CJK/emoji at 12/30 cols, resize and sanitization", async () => {
  const { getHostRoot } = await import("./harness.mjs");
  const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");
  const visibleWidth = tui.visibleWidth;

  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const mock = createMockContext();

  // Untrusted text containing C1 controls, 8-bit CSI, OSC, DCS, bidi, collapsed newlines, CJK and emoji
  const untrustedText = "待办任务\u0084\u009b31mRed\x1b]0;BadOSC\x07\x1bPq\"1;1;100\x1b\\Line1\r\n\tLine2\u202Ereversed\u202C🚀🎉";

  await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: untrustedText, status: "in_progress" },
      { text: "待办事项B：测试很长很长的中文描述文本超过宽度限制", status: "pending" },
    ],
  }, undefined, undefined, mock.ctx);

  const rawWidget = mock.getWidgetRaw();
  assert.equal(typeof rawWidget, "function", "widget must be registered as a factory function");

  const comp = mock.getWidgetComponent();
  assert.ok(comp, "factory returns component");
  assert.equal(typeof comp.render, "function", "component has render(width)");
  assert.equal(typeof comp.invalidate, "function", "component implements the host invalidation contract");
  assert.doesNotThrow(() => comp.invalidate());

  const stripTerminalSequences = tui.stripTerminalSequences;

  // 1. Render at 12 cols
  const lines12 = comp.render(12);
  assert.ok(lines12.length > 0);
  for (const line of lines12) {
    const vw = visibleWidth(line);
    assert.ok(vw <= 12, `line width ${vw} exceeds 12 cols: "${line}"`);
    // No raw unescaped C0/C1 control characters, bidi or leaked OSC
    const stripped = stripTerminalSequences(line);
    assert.doesNotMatch(stripped, /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    assert.doesNotMatch(line, /[\r\n\t]/);
    assert.doesNotMatch(line, /BadOSC/);
    assert.doesNotMatch(line, /31mRed/);
  }

  // 2. Resize with same component instance to 30 cols
  const lines30 = comp.render(30);
  assert.ok(lines30.length > 0);
  for (const line of lines30) {
    const vw = visibleWidth(line);
    assert.ok(vw <= 30, `line width ${vw} exceeds 30 cols: "${line}"`);
    const stripped = stripTerminalSequences(line);
    assert.doesNotMatch(stripped, /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    assert.doesNotMatch(line, /[\r\n\t]/);
    assert.doesNotMatch(line, /BadOSC/);
    assert.doesNotMatch(line, /31mRed/);
  }
});

test("UI rendering: themed widget uses semantic colors and keeps the header text-only", async () => {
  const { getHostRoot } = await import("./harness.mjs");
  const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");

  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const mock = createMockContext();

  await tool.definition.execute("call-1", {
    action: "set",
    items: [
      { text: "阻塞任务", status: "blocked", reason: "等待上游" },
      { text: "进行中任务", status: "in_progress" },
      { text: "待办任务", status: "pending" },
      { text: "已完成任务", status: "completed" },
    ],
  }, undefined, undefined, mock.ctx);

  const theme = createThemeStub();
  const comp = mock.getWidgetComponent(theme);
  assert.ok(comp, "factory returns component for a themed host");

  const lines = comp.render(60);
  assert.equal(lines.length, 7, "header + tasks + reason + details hint");
  for (const line of lines) {
    assert.ok(tui.visibleWidth(line) <= 60, `line width exceeds 60 cols: ${JSON.stringify(line)}`);
  }

  assert.match(lines[0], /\x1b\[/, "header carries ANSI styling");
  assert.ok(theme.tokens.includes("accent"), "accent token used for counts");
  assert.ok(theme.tokens.includes("warning"), "warning token used for the blocked task");
  assert.ok(theme.tokens.includes("success"), "success token used for the completed glyph");
  assert.ok(theme.tokens.includes("dim") || theme.tokens.includes("muted"), "secondary tokens used");

  const plain = lines.map((line) => tui.stripTerminalSequences(line));
  assert.match(plain[0], /待办 1\/4 完成 · 1 项受阻/);
  assert.match(plain[1], /✖ #1 阻塞任务/);
  assert.match(plain[2], /└ 等待上游/);
  assert.match(plain[3], /◐ #2 进行中任务/);
  assert.match(plain[4], /○ #3 待办任务/);
  assert.match(plain[5], /✓ #4 已完成任务/);

  // Narrow terminals stay within bounds without leaking escapes.
  const narrow = comp.render(12);
  assert.ok(narrow.length > 0);
  for (const line of narrow) {
    assert.ok(tui.visibleWidth(line) <= 12, `narrow line exceeds 12 cols: ${JSON.stringify(line)}`);
    assert.doesNotMatch(tui.stripTerminalSequences(line), /[\x00-\x1f\x7f-\x9f]/);
  }
});

test("regression: simulated session_start reasons and invalid latest snapshot does not fall back", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, ext, createMockContext } = harness;

  const sessionStartHandlers = ext.handlers.get("session_start") || [];
  assert.ok(sessionStartHandlers.length > 0, "session_start handler registered");

  // 1. Test simulated reasons: "new", "reload", "resume", "fork"
  for (const reason of ["new", "reload", "resume", "fork"]) {
    const branch = [
      {
        type: "custom",
        customType: "pi-todo-state",
        data: {
          version: 1,
          items: [{ id: 1, text: `Task for ${reason}`, status: "pending" }],
        },
      },
    ];
    const mock = createMockContext({
      sessionManager: { getBranch: () => branch },
    });
    await sessionStartHandlers[0]({ type: "session_start", reason }, mock.ctx);
    const listRes = await tool.definition.execute("check-" + reason, { action: "list" }, undefined, undefined, mock.ctx);
    assert.match(listRes.content[0].text, new RegExp(`Task for ${reason}`));
  }

  // 2. Branch has older valid snapshot, followed by corrupt latest snapshot:
  // MUST NOT fall back to older valid snapshot; state must be empty!
  const branchWithCorruptLatest = [
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: 1, text: "Old valid task", status: "pending" }],
      },
    },
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: "bad_id", text: 12345 }], // corrupt!
      },
    },
  ];

  const corruptMock = createMockContext({
    sessionManager: { getBranch: () => branchWithCorruptLatest },
  });
  await sessionStartHandlers[0]({ type: "session_start", reason: "resume" }, corruptMock.ctx);
  assert.ok(
    corruptMock.notifications.some((n) => n.type === "warning"),
    "warning notification triggered"
  );
  const listAfterCorrupt = await tool.definition.execute("check-corrupt", { action: "list" }, undefined, undefined, corruptMock.ctx);
  assert.doesNotMatch(listAfterCorrupt.content[0].text, /Old valid task/, "must not fall back to previous valid snapshot");
  assert.match(listAfterCorrupt.content[0].text, /empty|暂无/i);
});

test("UI rendering: parallel in_progress count appears in widget header and /todos title when >1", async () => {
  const { getHostRoot } = await import("./harness.mjs");
  const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");

  const harness = await createExtensionTestHarness();
  const { tool, todosCmd, ext, createMockContext } = harness;
  const mock = createMockContext();

  await tool.definition.execute("parallel-ui", {
    action: "set",
    items: [
      { text: "Worker A", status: "in_progress" },
      { text: "Worker B", status: "in_progress" },
      { text: "Queued C", status: "pending" },
      { text: "Blocked D", status: "blocked", reason: "waiting" },
      { text: "Done E", status: "completed" },
      { text: "Queued F", status: "pending" },
      { text: "Queued G", status: "pending" },
    ],
  }, undefined, undefined, mock.ctx);

  const lines = mock.getWidgetContent(120);
  assert.match(lines[0], /待办 1\/7 完成 · 2 项进行中 · 1 项受阻/);
  assert.equal(lines.filter(l => /◐/.test(l)).length, 2, "all parallel in_progress tasks shown in widget");
  assert.match(lines.at(-1), /另有 2 项 · \/todos 查看全部/);

  // Collapsed header still displays parallel count
  await ext.shortcuts.get("alt+t").handler(mock.ctx);
  const collapsedLines = mock.getWidgetContent(120);
  assert.equal(collapsedLines.length, 1);
  assert.match(collapsedLines[0], /▸ 待办 1\/7 完成 · 2 项进行中 · 1 项受阻/);

  // /todos dialog title also surfaces parallel active count
  await todosCmd.handler("", mock.ctx);
  const detailLines = mock.getDetails().component.render(80).map(l => tui.stripTerminalSequences(l));
  assert.match(detailLines[0], /待办事项 · 1\/7 完成 · 2 项进行中/);
});

test("UI regression: collapsed single active task is sanitized and preserves blocked count", async () => {
  const { getHostRoot } = await import("./harness.mjs");
  const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");
  const { tool, todosCmd, createMockContext } = await createExtensionTestHarness();
  const mock = createMockContext();
  await tool.definition.execute("set-ui", { action: "set", items: [
    { text: "中文任务\x1b[31m安全\x1b[0m", status: "in_progress" },
    { text: "Blocked", status: "blocked", reason: "waiting" },
  ] }, undefined, undefined, mock.ctx);
  await todosCmd.handler("toggle", mock.ctx);
  const wide = mock.getWidgetContent(120)[0];
  assert.match(wide, /1 项受阻/);
  assert.match(wide, /◐ #1 中文任务安全/);
  assert.doesNotMatch(wide, /\x1b/);
  const narrow = mock.getWidgetContent(35)[0];
  assert.match(narrow, /1 项受阻/);
  assert.ok(tui.visibleWidth(narrow) <= 35);
});

test("UI regression: closed mixed and cancelled plans report closure", async () => {
  const { tool, createMockContext } = await createExtensionTestHarness();
  const mock = createMockContext();
  for (const items of [
    [{ text: "Done", status: "completed" }, { text: "Cancelled", status: "cancelled" }],
    [{ text: "Cancelled", status: "cancelled" }],
  ]) {
    await tool.definition.execute("closed-ui", { action: "set", items }, undefined, undefined, mock.ctx);
    assert.match(mock.getWidgetContent(120)[0], /已结束/);
  }
});

for (const [name, items, summary] of [
  ["all completed", [{ text: "A", status: "completed" }, { text: "B", status: "completed" }], "2/2 全部完成"],
  ["mixed closed", [{ text: "A", status: "completed" }, { text: "B", status: "cancelled" }], "已结束 · 1 项完成 · 1 项取消"],
  ["all cancelled", [{ text: "A", status: "cancelled" }, { text: "B", status: "cancelled" }], "已结束 · 0 项完成 · 2 项取消"],
]) {
  test(`terminal summary: ${name}`, async () => {
    const { getHostRoot } = await import("./harness.mjs");
    const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");
    const { tool, todosCmd, createMockContext } = await createExtensionTestHarness();
    const mock = createMockContext();
    await tool.definition.execute("terminal-summary", { action: "set", items }, undefined, undefined, mock.ctx);
    assert.equal(mock.getWidgetContent(120)[0], `│ ▾ 待办 ${summary} · Alt+T 折叠`);
    await todosCmd.handler("", mock.ctx);
    assert.equal(tui.stripTerminalSequences(mock.getDetails().component.render(120)[0]), `待办事项 · ${summary} (按 ESC 退出)`);
  });
}

test("UI regression: blocked reasons fit eight widget lines and details stay complete", async () => {
  const { getHostRoot } = await import("./harness.mjs");
  const tui = await import(getHostRoot() + "/@earendil-works/pi-tui/dist/index.js");
  const { tool, todosCmd, createMockContext } = await createExtensionTestHarness();
  const mock = createMockContext();
  const items = Array.from({ length: 6 }, (_, i) => ({ text: `任务${i + 1}`, status: "blocked", reason: `原因${i + 1}` }));
  await tool.definition.execute("blocked-ui", { action: "set", items }, undefined, undefined, mock.ctx);
  const lines = mock.getWidgetContent(80);
  assert.equal(lines.length, 8);
  assert.match(lines.at(-1), /另有 3 项/);
  assert.match(lines.join("\n"), /任务3/);
  assert.doesNotMatch(lines.join("\n"), /任务4/);
  await todosCmd.handler("", mock.ctx);
  const details = mock.getDetails().component.render(80).map(l => tui.stripTerminalSequences(l)).join("\n");
  for (let i = 1; i <= 6; i++) {
    assert.match(details, new RegExp(`任务${i}`));
    assert.match(details, new RegExp(`原因${i}`));
  }
});
