import test from "node:test";
import assert from "node:assert/strict";
import { createExtensionTestHarness } from "./harness.mjs";
import { MAX_ITEMS, MAX_TEXT, MAX_REASON } from "../state.ts";

test("boundaries: MAX_ITEMS, MAX_TEXT, MAX_REASON enforcement", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const { ctx } = createMockContext();

  // 1. Text length boundary
  const validText = "a".repeat(MAX_TEXT);
  const tooLongText = "a".repeat(MAX_TEXT + 1);

  const resValidText = await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: validText }],
  }, undefined, undefined, ctx);
  assert.equal(resValidText.isError, undefined, "160 chars text should succeed");

  const resTooLongText = await tool.definition.execute("call-2", {
    action: "set",
    items: [{ text: tooLongText }],
  }, undefined, undefined, ctx);
  assert.equal(resTooLongText.isError, true, "161 chars text should fail");

  // 2. Reason length boundary
  const validReason = "r".repeat(MAX_REASON);
  const tooLongReason = "r".repeat(MAX_REASON + 1);

  const resValidReason = await tool.definition.execute("call-3", {
    action: "set",
    items: [{ text: "Blocked task", status: "blocked", reason: validReason }],
  }, undefined, undefined, ctx);
  assert.equal(resValidReason.isError, undefined, "240 chars reason should succeed");

  const resTooLongReason = await tool.definition.execute("call-4", {
    action: "set",
    items: [{ text: "Blocked task", status: "blocked", reason: tooLongReason }],
  }, undefined, undefined, ctx);
  assert.equal(resTooLongReason.isError, true, "241 chars reason should fail");

  // 3. MAX_ITEMS boundary
  const items20 = Array.from({ length: MAX_ITEMS }, (_, i) => ({ text: `Task ${i + 1}` }));
  const res20 = await tool.definition.execute("call-5", {
    action: "set",
    items: items20,
  }, undefined, undefined, ctx);
  assert.equal(res20.isError, undefined, "20 items should succeed");

  const items21 = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ text: `Task ${i + 1}` }));
  const res21 = await tool.definition.execute("call-6", {
    action: "set",
    items: items21,
  }, undefined, undefined, ctx);
  assert.equal(res21.isError, true, "21 items should fail");
});

test("validation: blank text and whitespace reason rejection", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, createMockContext } = harness;
  const { ctx } = createMockContext();

  const resBlankText = await tool.definition.execute("call-1", {
    action: "set",
    items: [{ text: "   \t  \n " }],
  }, undefined, undefined, ctx);
  assert.equal(resBlankText.isError, true, "whitespace-only title rejected");

  const resBlankReason = await tool.definition.execute("call-2", {
    action: "set",
    items: [{ text: "Valid title", status: "blocked", reason: "   " }],
  }, undefined, undefined, ctx);
  assert.equal(resBlankReason.isError, true, "whitespace-only reason rejected");
});

test("snapshot restore reports all independent validation errors at once", async () => {
  const harness = await createExtensionTestHarness();
  const branch = [{
    type: "custom",
    customType: "pi-todo-state",
    data: {
      version: 1,
      items: [
        { id: 1, text: "", status: "pending" },
        { id: 2, text: "blocked item", status: "blocked" },
        { id: 3, text: "bad status", status: "unknown" },
      ],
    },
  }];
  const mock = harness.createMockContext({ sessionManager: { getBranch: () => branch } });
  await harness.ext.handlers.get("session_start")[0]({ type: "session_start", reason: "resume" }, mock.ctx);

  const warning = mock.notifications.find(n => n.type === "warning");
  assert.ok(warning, "invalid snapshot must warn");
  assert.match(warning.msg, /3 errors/);
  assert.match(warning.msg, /Item 1: Task text cannot be blank/);
  assert.match(warning.msg, /Item 2 is blocked but missing non-blank reason/);
  assert.match(warning.msg, /Item 3 has invalid status/);
  const result = await harness.tool.definition.execute("list", { action: "list" }, undefined, undefined, mock.ctx);
  assert.deepEqual(result.structuredContent.items, [], "invalid snapshot resets state");
});

test("session_tree handler: restores state when branch switches", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, ext, createMockContext } = harness;

  const sessionTreeHandlers = ext.handlers.get("session_tree") || [];
  assert.ok(sessionTreeHandlers.length > 0, "session_tree handler registered");

  const branchA = [
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: 1, text: "Branch A task", status: "pending" }],
      },
    },
  ];

  const mockCtx = createMockContext({
    sessionManager: { getBranch: () => branchA },
  });

  await sessionTreeHandlers[0]({}, mockCtx.ctx);
  const resA = await tool.definition.execute("call-1", { action: "list" }, undefined, undefined, mockCtx.ctx);
  assert.match(resA.content[0].text, /Branch A task/);

  // Switch branch to branch B
  const branchB = [
    {
      type: "custom",
      customType: "pi-todo-state",
      data: {
        version: 1,
        items: [{ id: 1, text: "Branch B task", status: "in_progress" }],
      },
    },
  ];
  mockCtx.ctx.sessionManager.getBranch = () => branchB;

  await sessionTreeHandlers[0]({}, mockCtx.ctx);
  const resB = await tool.definition.execute("call-2", { action: "list" }, undefined, undefined, mockCtx.ctx);
  assert.match(resB.content[0].text, /Branch B task/);
  assert.doesNotMatch(resB.content[0].text, /Branch A task/);
});

test("snapshot recovery rejects nonsequential ids without reviving an older plan", async () => {
  const harness = await createExtensionTestHarness();
  const snapshot = (ids) => ({
    type: "custom", customType: "pi-todo-state",
    data: { version: 1, items: ids.map((id) => ({ id, text: `Task ${id}`, status: "pending" })) },
  });
  for (const ids of [[99], [1, 3], [2, 1], [Number.MAX_SAFE_INTEGER + 1]]) {
    const mock = harness.createMockContext({
      sessionManager: { getBranch: () => [snapshot([1]), snapshot(ids)] },
    });
    await harness.ext.handlers.get("session_start")[0]({ type: "session_start", reason: "resume" }, mock.ctx);
    const result = await harness.tool.definition.execute("list", { action: "list" }, undefined, undefined, mock.ctx);
    assert.deepEqual(result.structuredContent.items, [], `invalid ids ${ids} must clear current plan`);
    assert.equal(mock.notifications.length, 1, "corrupt latest snapshot must warn");
    assert.equal(mock.getWidgetContent(), undefined);
    assert.equal(harness.customEntries.length, 0, "recovery must not rewrite session history");
  }
});

test("snapshot recovery restores both historical single-active and parallel multi-in_progress v1 snapshots", async () => {
  const harness = await createExtensionTestHarness();
  const start = harness.ext.handlers.get("session_start")[0];

  // Historical single in_progress v1 snapshot
  const singleBranch = [{
    type: "custom",
    customType: "pi-todo-state",
    data: {
      version: 1,
      items: [
        { id: 1, text: "Legacy active", status: "in_progress" },
        { id: 2, text: "Legacy pending", status: "pending" },
      ],
    },
  }];
  const singleMock = harness.createMockContext({ sessionManager: { getBranch: () => singleBranch } });
  await start({ type: "session_start", reason: "resume" }, singleMock.ctx);
  const singleList = await harness.tool.definition.execute("legacy-list", { action: "list" }, undefined, undefined, singleMock.ctx);
  assert.deepEqual(singleList.structuredContent.items.map(i => [i.id, i.status]), [[1, "in_progress"], [2, "pending"]]);
  assert.equal(singleMock.notifications.some(n => n.type === "warning"), false);

  // Parallel multi-in_progress v1 snapshot
  const parallelBranch = [{
    type: "custom",
    customType: "pi-todo-state",
    data: {
      version: 1,
      items: [
        { id: 1, text: "Parallel A", status: "in_progress" },
        { id: 2, text: "Parallel B", status: "in_progress" },
        { id: 3, text: "Blocked C", status: "blocked", reason: "waiting on A & B" },
      ],
    },
  }];
  const parallelMock = harness.createMockContext({ sessionManager: { getBranch: () => parallelBranch } });
  await start({ type: "session_start", reason: "resume" }, parallelMock.ctx);
  const parallelList = await harness.tool.definition.execute("parallel-list", { action: "list" }, undefined, undefined, parallelMock.ctx);
  assert.deepEqual(
    parallelList.structuredContent.items,
    [
      { id: 1, text: "Parallel A", status: "in_progress" },
      { id: 2, text: "Parallel B", status: "in_progress" },
      { id: 3, text: "Blocked C", status: "blocked", reason: "waiting on A & B" },
    ]
  );
  assert.equal(parallelMock.notifications.some(n => n.type === "warning"), false);
});

test("stale-write guard: expectedVersion and expectedHash prevent overwriting newer state", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, customEntries, sentMessages, createMockContext } = harness;
  const { ctx } = createMockContext();

  // Initial list: version 0
  const initial = await tool.definition.execute("list-0", { action: "list" }, undefined, undefined, ctx);
  assert.equal(initial.structuredContent.stateVersion, 0);
  assert.ok(initial.structuredContent.stateHash);

  // Set with matching expectedVersion and expectedHash succeeds -> version 1
  const set1 = await tool.definition.execute("set-1", {
    action: "set",
    items: [{ text: "Step 1", status: "in_progress" }],
    expectedVersion: initial.structuredContent.stateVersion,
    expectedHash: initial.structuredContent.stateHash,
  }, undefined, undefined, ctx);
  assert.equal(set1.isError, undefined);
  assert.equal(set1.structuredContent.stateVersion, 1);
  assert.notEqual(set1.structuredContent.stateHash, initial.structuredContent.stateHash);

  // Stale expectedVersion (0) is rejected atomically without mutating state
  const entriesBeforeStale = customEntries.length;
  const msgsBeforeStale = sentMessages.length;
  const staleVersionRes = await tool.definition.execute("stale-ver", {
    action: "update",
    updates: [{ id: 1, status: "completed" }],
    expectedVersion: 0,
  }, undefined, undefined, ctx);
  assert.equal(staleVersionRes.isError, true);
  assert.match(staleVersionRes.structuredContent.error, /Stale write rejected/);
  assert.equal(staleVersionRes.structuredContent.stateVersion, 1);
  assert.equal(staleVersionRes.structuredContent.stateHash, set1.structuredContent.stateHash);
  assert.equal(staleVersionRes.structuredContent.items[0].status, "in_progress");
  assert.equal(customEntries.length, entriesBeforeStale);
  assert.equal(sentMessages.length, msgsBeforeStale);

  // Stale expectedHash is rejected atomically
  const staleHashRes = await tool.definition.execute("stale-hash", {
    action: "clear",
    expectedHash: initial.structuredContent.stateHash,
  }, undefined, undefined, ctx);
  assert.equal(staleHashRes.isError, true);
  assert.match(staleHashRes.structuredContent.error, /Stale write rejected/);
  assert.equal(staleHashRes.structuredContent.items.length, 1);
  assert.equal(customEntries.length, entriesBeforeStale);
  assert.equal(sentMessages.length, msgsBeforeStale);

  // Retry with current version and hash succeeds -> version 2
  const retryRes = await tool.definition.execute("retry-1", {
    action: "update",
    updates: [{ id: 1, status: "completed" }],
    expectedVersion: set1.structuredContent.stateVersion,
    expectedHash: set1.structuredContent.stateHash,
  }, undefined, undefined, ctx);
  assert.equal(retryRes.isError, undefined);
  assert.equal(retryRes.structuredContent.stateVersion, 2);
  assert.equal(retryRes.structuredContent.items[0].status, "completed");
});

test("stale-write guard: detects concurrent branch writes from another subagent", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, customEntries, createMockContext } = harness;
  const { ctx } = createMockContext();

  const set1 = await tool.definition.execute("set-1", {
    action: "set",
    items: [{ text: "Shared task", status: "pending" }],
  }, undefined, undefined, ctx);
  assert.equal(set1.isError, undefined);
  const entriesBeforeConcurrent = customEntries.length;

  // Simulate another subagent appending a newer snapshot directly to the branch
  customEntries.push({
    type: "custom",
    customType: "pi-todo-state",
    data: {
      version: 1,
      stateVersion: 2,
      items: [
        { id: 1, text: "Shared task", status: "completed" },
        { id: 2, text: "Subagent added task", status: "in_progress" },
      ],
    },
  });

  // Our stale update must be rejected and synced to the newer branch state
  const staleRes = await tool.definition.execute("stale-update", {
    action: "update",
    updates: [{ id: 1, status: "in_progress" }],
  }, undefined, undefined, ctx);
  assert.equal(staleRes.isError, true);
  assert.match(staleRes.structuredContent.error, /Stale state/);
  assert.equal(staleRes.structuredContent.items.length, 2);
  assert.equal(staleRes.structuredContent.items[0].status, "completed");
  assert.equal(staleRes.structuredContent.items[1].text, "Subagent added task");
  assert.equal(customEntries.length, entriesBeforeConcurrent + 1, "rejected stale write must not append");

  // Subsequent write after syncing succeeds
  const nextRes = await tool.definition.execute("next-update", {
    action: "update",
    updates: [{ id: 2, status: "completed" }],
    expectedVersion: staleRes.structuredContent.stateVersion,
    expectedHash: staleRes.structuredContent.stateHash,
  }, undefined, undefined, ctx);
  assert.equal(nextRes.isError, undefined);
  assert.equal(nextRes.structuredContent.items[1].status, "completed");
});

test("headless (json/print) mode skips TUI widget rendering and empty list auto-hides panel", async () => {
  const harness = await createExtensionTestHarness();
  const { tool, todosCmd, ext, createMockContext } = harness;

  for (const overrides of [
    { mode: "json", hasUI: false },
    { mode: "print", hasUI: false },
    { mode: "tui", hasUI: false },
  ]) {
    let setWidgetCalls = 0;
    let customCalls = 0;
    const mock = createMockContext({
      ...overrides,
      ui: {
        setWidget: () => { setWidgetCalls++; },
        custom: async () => { customCalls++; },
      },
    });

    await ext.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, mock.ctx);
    await tool.definition.execute("headless-set", {
      action: "set",
      items: [{ text: "Headless task", status: "in_progress" }],
    }, undefined, undefined, mock.ctx);
    await todosCmd.handler("", mock.ctx);
    await todosCmd.handler("toggle", mock.ctx);
    await tool.definition.execute("headless-clear", { action: "clear" }, undefined, undefined, mock.ctx);

    assert.equal(setWidgetCalls, 0, `setWidget must not be called in ${overrides.mode} (hasUI=${overrides.hasUI})`);
    assert.equal(customCalls, 0, `/todos dialog must not open in ${overrides.mode} (hasUI=${overrides.hasUI})`);
  }

  // TUI mode: widget shows on set, and auto-hides (clears widget) when list becomes empty
  const tuiMock = createMockContext({ mode: "tui", hasUI: true });
  await tool.definition.execute("tui-set", {
    action: "set",
    items: [{ text: "Visible task", status: "in_progress" }],
  }, undefined, undefined, tuiMock.ctx);
  assert.ok(tuiMock.getWidgetContent(80), "widget should render when items exist");

  const comp = tuiMock.getWidgetComponent();
  await tool.definition.execute("tui-clear", { action: "clear" }, undefined, undefined, tuiMock.ctx);
  assert.equal(tuiMock.getWidgetRaw(), undefined, "clear must auto-hide widget by setting undefined");
  assert.deepEqual(comp.render(80), [], "existing widget component must render empty when list becomes empty");
});
