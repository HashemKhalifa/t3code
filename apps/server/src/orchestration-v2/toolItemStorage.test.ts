import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@rstest/core";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";

import { makeDynamicToolItem } from "../../testkit/PersistenceFixtures.ts";
import { capToolItemForStorage, expireToolItemOutput } from "./toolItemStorage.ts";

const tool = (input: unknown, output: unknown): OrchestrationV2TurnItem =>
  makeDynamicToolItem(ThreadId.make("thread"), TurnItemId.make("item"), DateTime.makeUnsafe(0), {
    input,
    output,
  });

describe("capToolItemForStorage", () => {
  it("cuts long text from the middle and keeps the value's shape and images", () => {
    const image = { type: "image", mimeType: "image/png", data: "A".repeat(200_000) };
    const text = `start ${"x".repeat(200_000)} end`;
    const capped = capToolItemForStorage(
      tool({ content: text, path: "a.ts" }, { content: [{ type: "text", text }, image] }),
    );
    expect(capped).toMatchObject({
      input: { content: expect.stringMatching(/^start x[^]*x end$/), path: "a.ts" },
      output: { content: [{ type: "text", text: expect.stringContaining("removed") }, image] },
    });
    // Every later update of the item passes through here again.
    expect(capToolItemForStorage(capped)).toBe(capped);
    expect(JSON.stringify({ ...capped, output: null }).length).toBeLessThan(140_000);
  });

  it("keeps a long thread read parseable, because its row shows that thread's title", () => {
    const text = JSON.stringify({
      thread: { threadId: "thread:read", title: "Read" },
      items: ["x".repeat(120_000)],
    });
    const item = tool({}, [{ type: "text", text }]);
    expect(capToolItemForStorage(item)).toBe(item);
    expect(
      compactDynamicToolOutput([{ type: "text", text }], "t3_thread_read")?.thread?.title,
    ).toBe("Read");
  });

  it("leaves an MCP app's call whole, because its frame receives it", () => {
    const item = tool({ html: "x".repeat(200_000) }, { t3McpApp: {}, result: "x".repeat(200_000) });
    expect(capToolItemForStorage(item)).toBe(item);
  });
});

describe("retained command evidence", () => {
  const command = (output: string) => {
    const {
      type: _type,
      output: _output,
      ...base
    } = makeDynamicToolItem(
      ThreadId.make("thread"),
      TurnItemId.make("command"),
      DateTime.makeUnsafe(0),
      { input: {}, output: {} },
    );
    return {
      ...base,
      type: "command_execution" as const,
      input: "cat guide",
      output,
      status: "completed" as const,
      exitCode: 0,
    };
  };
  it("preserves complete native input and output and marks caps and previews unavailable", () => {
    const unknown = capToolItemForStorage(command("guide"));
    expect(unknown).not.toHaveProperty("retainedCommandComplete");
    const genuine = capToolItemForStorage({ ...command("guide"), retainedCommandComplete: true });
    expect(genuine).toMatchObject({ retainedCommandComplete: true, output: "guide", exitCode: 0 });
    const large = capToolItemForStorage({
      ...command("😀".repeat(90_000)),
      retainedCommandComplete: true,
    });
    expect(large).toMatchObject({
      retainedCommandComplete: false,
      output: expect.stringContaining("removed"),
    });
    expect(capToolItemForStorage(large)).toBe(large);
    expect(
      capToolItemForStorage({ ...command("shortened"), retainedCommandComplete: false }),
    ).toMatchObject({
      retainedCommandComplete: false,
    });
    expect(
      capToolItemForStorage({
        ...command("still running"),
        status: "running",
        retainedCommandComplete: true,
      }),
    ).toMatchObject({
      retainedCommandComplete: false,
    });
    expect(capToolItemForStorage({ ...command(""), retainedCommandComplete: true })).toMatchObject({
      retainedCommandComplete: true,
      output: "",
    });
    expect(capToolItemForStorage({ ...command("preview"), savedOutputPath: null })).toMatchObject({
      retainedCommandComplete: false,
    });
    expect(capToolItemForStorage({ ...command("withheld"), outputOmitted: true })).toMatchObject({
      retainedCommandComplete: false,
    });
    expect(
      expireToolItemOutput({ ...command("x".repeat(3_000)), retainedCommandComplete: true }),
    ).toMatchObject({
      retainedCommandComplete: false,
      output: expect.stringContaining("truncated"),
    });
  });
});
