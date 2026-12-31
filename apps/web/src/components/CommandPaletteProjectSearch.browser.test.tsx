import { page } from "@rstest/browser";
import "../index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2SearchThreadInput } from "@t3tools/contracts/orchestrationV2";
import type { ProjectCodeQueryInput, ProjectCodeQueryResult } from "@t3tools/contracts/projectCode";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useRouterState } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { expect, it, rs } from "@rstest/core";

import { act, fakeTimers, render } from "../../test/render";

const state = rs.hoisted(() => ({
  queries: [] as Array<{ kind: string; input: unknown }>,
  reading: false,
  holdSymbols: false,
  permission: null as Atom.Writable<boolean> | null,
  progression: "none" as "none" | "complete" | "failed" | "never",
  rounds: 0,
  progressiveAtom: null as Atom.Atom<
    AsyncResult.AsyncResult<ProjectCodeQueryResult, unknown>
  > | null,
  symbolAtoms: new Map<
    string,
    Atom.Writable<AsyncResult.AsyncResult<ProjectCodeQueryResult, unknown>>
  >(),
}));

rs.mock(import("../state/server"), () => {
  const actual = rs.requireActual<typeof import("../state/server")>("../state/server");
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make([]),
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: () =>
        Atom.make({
          environment: { capabilities: { projectCode: true } },
          threadFind: true,
        }),
    },
  } as never;
});
rs.mock(
  import("../state/orchestration"),
  () =>
    ({
      orchestrationEnvironment: {
        threadSearch: (target: { input: unknown }) => {
          state.queries.push({ kind: "conversations", input: target.input });
          return Atom.make(
            AsyncResult.success({
              matches: [
                {
                  threadId: ThreadId.make("thread-b"),
                  projectId: ProjectId.make("project"),
                  source: "assistant",
                  messageId: MessageId.make("message-b"),
                  snippet: "We retry the token refresh once",
                  messageCreatedAt: null,
                },
              ],
            }),
          );
        },
        // Thread "thread-b" has one match in message-a, then two in message-b; like the
        // server, the first match at or after `start` is selected.
        threadFind: (target: { input: OrchestrationV2SearchThreadInput }) => {
          state.queries.push({ kind: "thread-find", input: target.input });
          const navigation = [
            { entryId: "message-a", runId: null, count: 1, startIndex: 0 },
            { entryId: "message-b", runId: null, count: 2, startIndex: 1 },
          ];
          const selected =
            navigation.find((entry) => entry.entryId === target.input.start?.entryId) ??
            navigation[0]!;
          return Atom.make(
            AsyncResult.success({
              snapshotSequence: 1,
              totalMatches: 3,
              activeIndex: selected.startIndex,
              navigation,
              match: { entryId: selected.entryId, runId: null, occurrence: 0 },
            }),
          );
        },
      },
    }) as never,
);
const codeResult: ProjectCodeQueryResult = {
  operation: "search",
  checkoutPath: "/repo",
  matches: [
    {
      score: 1,
      highlights: [],
      symbol: {
        id: "refresh",
        name: "refreshToken",
        qualifiedName: "refreshToken",
        kind: "function",
        language: "typescript",
        path: "src/auth.ts",
        startLine: 42,
        endLine: 50,
        startColumn: 0,
        endColumn: 1,
        signature: null,
        isExported: true,
      },
    },
  ],
  nodes: [],
  edges: [],
  files: [],
  unresolvedReferences: [],
  selection: { state: "not-required", candidates: [] },
  sourceDigests: [],
  stats: null,
  coverage: {
    state: "complete",
    catalogRevision: "test",
    relationSemantics: "static-candidates",
    columnEncoding: "utf16-code-units",
    languages: ["typescript"],
    filesListed: 1,
    filesIndexed: 1,
    filesSkipped: 0,
    filesUnsupported: 0,
    filesFailed: 0,
    pendingReferences: 0,
    resultLimitReached: false,
    limitations: [],
  },
};
const readingIndex: ProjectCodeQueryResult["index"] = {
  state: "indexing",
  indexedCommit: null,
  headCommit: null,
  generation: 1,
  indexedAt: null,
  changedFiles: 0,
  changedPaths: [],
};
rs.mock(
  import("../state/projectCode"),
  () =>
    ({
      projectCode: {
        paletteSearch: Object.assign(
          (target: { input: ProjectCodeQueryInput }) => {
            if (target.input.query.operation !== "search")
              throw new Error("expected palette search");
            const text = target.input.query.text;
            if (state.progression !== "none") {
              if (state.progressiveAtom) return state.progressiveAtom;
              state.queries.push({ kind: "symbols", input: target.input });
              state.progressiveAtom = Atom.make(() => {
                const round = ++state.rounds;
                const partial = AsyncResult.success({ ...codeResult, index: readingIndex });
                if (round === 1 || state.progression === "never") return partial;
                if (state.progression === "failed") {
                  return AsyncResult.failureWithPrevious(
                    Cause.fail(new Error("follow-up failed")),
                    { previous: Option.some(partial) },
                  );
                }
                return AsyncResult.success(codeResult);
              });
              return state.progressiveAtom;
            }
            const existing = state.symbolAtoms.get(text);
            if (existing) return existing;
            state.queries.push({ kind: "symbols", input: target.input });
            const atom = Atom.make<AsyncResult.AsyncResult<ProjectCodeQueryResult, unknown>>(
              state.holdSymbols
                ? AsyncResult.initial(true)
                : state.reading
                  ? AsyncResult.success({ ...codeResult, index: readingIndex }, { waiting: true })
                  : AsyncResult.success(codeResult),
            );
            state.symbolAtoms.set(text, atom);
            return atom;
          },
          { permissionAtom: () => (state.permission ??= Atom.make(true)) },
        ),
      },
    }) as never,
);
rs.mock(
  import("../state/entities"),
  () =>
    ({
      useProjects: () => [],
      useThreadProjection: () => null,
      usePaletteThreadShells: () => [
        { environmentId: "env", id: "thread-b", title: "Auth refresh bug" },
      ],
    }) as never,
);
rs.mock(import("../hooks/useHandleNewThread"), () => ({ useHandleNewThread: () => ({}) }) as never);

import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { OpenProjectSearchPalette, type ProjectSearchTarget } from "./CommandPaletteProjectSearch";
import { ThreadFindBar } from "./chat/ThreadFindBar";
import { useThreadFind } from "./chat/useThreadFind";

import { within } from "@testing-library/dom";

const target: ProjectSearchTarget = {
  environmentId: EnvironmentId.make("env"),
  projectId: ProjectId.make("project"),
  projectName: "Demo",
  threadRef: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread-a") },
  serverThreadId: ThreadId.make("thread-a"),
};

function RoutedThreadFind() {
  const threadId = useRouterState({ select: (router) => router.location.pathname.split("/")[2] });
  // Keyed like a thread view, so the target thread's find mounts only after navigation.
  return threadId ? <ThreadFindView key={threadId} threadId={ThreadId.make(threadId)} /> : null;
}

function ThreadFindView(props: { readonly threadId: ThreadId }) {
  const find = useThreadFind({
    thread: scopeThreadRef(target.environmentId, props.threadId),
    enabled: true,
  });
  return (
    <div data-thread={props.threadId}>
      <ThreadFindBar {...find.barProps} stepRef={null} />
      <output aria-label="Active match">{find.timelineProps.activeFindMatch?.entryId}</output>
    </div>
  );
}

function setup() {
  state.queries.length = 0;
  state.reading = false;
  state.holdSymbols = false;
  state.permission = null;
  state.progression = "none";
  state.rounds = 0;
  state.progressiveAtom = null;
  state.symbolAtoms.clear();
  useRightPanelStore.setState({ byThreadKey: {} });
  return { registry: AtomRegistry.make(), setOpen: rs.fn() };
}

it("opens symbols and conversations", async () => {
  const { registry, setOpen } = setup();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <OpenProjectSearchPalette target={target} setOpen={setOpen} />
      <RoutedThreadFind />
    </RegistryContext.Provider>,
    { router: "/env/thread-a" },
  );

  await screen.getByRole("combobox").fill("refresh token");

  await expect.element(screen.getByText("Auth refresh bug")).toBeVisible();
  await expect.element(screen.getByText("function · src/auth.ts:42")).toBeVisible();
  expect(state.queries.map((query) => query.kind).toSorted()).toEqual(["conversations", "symbols"]);
  expect(state.queries.find((query) => query.kind === "symbols")?.input).toEqual({
    projectId: target.projectId,
    threadId: target.serverThreadId,
    query: { operation: "search", text: "refresh token", limit: 8 },
  });

  await screen.getByText("function · src/auth.ts:42").click();
  expect(setOpen).toHaveBeenCalledWith(false);
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, target.threadRef),
  ).toMatchObject({ relativePath: "src/auth.ts", revealLine: 42 });

  await screen.getByText("Auth refresh bug").click();
  await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/env/thread-b"));
  // The conversation lands on its message, finding the query's longest word since the
  // snippet does not hold the whole query as typed.
  await expect.element(screen.getByPlaceholder("Find in thread")).toHaveValue("refresh");
  await expect
    .element(screen.getByRole("status", { name: "Active match" }))
    .toContainText("message-b");
  const findBar = within(screen.container).getByRole("search", {
    name: "Find in thread",
  });
  await expect
    .element(page.elementLocator(findBar).locator("span[aria-hidden]"))
    .toContainText("2/3");
  expect(state.queries.find((query) => query.kind === "thread-find")?.input).toMatchObject({
    threadId: "thread-b",
    query: "refresh",
    start: { entryId: "message-b", occurrence: 0 },
  });
});

it("opens a symbol while the rest of the checkout is still being read", async () => {
  const { registry, setOpen } = setup();
  state.reading = true;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <OpenProjectSearchPalette target={target} setOpen={setOpen} />
    </RegistryContext.Provider>,
    { router: "/env/thread-a" },
  );

  await screen.getByRole("combobox").fill("refresh token");

  await expect
    .element(screen.getByText("Still reading this checkout. More matches may appear."))
    .toBeVisible();
  await screen.getByText("function · src/auth.ts:42").click();
  expect(setOpen).toHaveBeenCalledWith(false);
});

it("dispatches current symbols within one typing frame without starting conversation search", async () => {
  const { registry, setOpen } = setup();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <OpenProjectSearchPalette target={target} setOpen={setOpen} />
    </RegistryContext.Provider>,
    { router: "/env/thread-a" },
  );
  using _timers = fakeTimers();
  await screen.getByRole("combobox").fill("re");
  await screen.getByRole("combobox").fill("ref");
  await screen.getByRole("combobox").fill("refresh token");
  expect(state.queries).toHaveLength(0);
  await act(() => rs.advanceTimersByTimeAsync(16));
  expect(state.queries).toEqual([
    {
      kind: "symbols",
      input: {
        projectId: target.projectId,
        threadId: target.serverThreadId,
        query: { operation: "search", text: "refresh token", limit: 8 },
      },
    },
  ]);
  expect(within(screen.container).getByText("function · src/auth.ts:42")).toBeTruthy();
  await screen.getByRole("combobox").fill("replacement");
  expect(within(screen.container).queryByText("function · src/auth.ts:42")).toBeNull();
  await act(() => rs.advanceTimersByTimeAsync(16));
  expect(state.queries.filter(({ kind }) => kind === "conversations")).toHaveLength(0);
  expect(state.queries.at(-1)?.input).toMatchObject({
    query: { operation: "search", text: "replacement" },
  });
  await act(() => rs.advanceTimersByTimeAsync(234));
  expect(state.queries.filter(({ kind }) => kind === "conversations")).toHaveLength(1);
});

it("coalesces paced typing while a symbol lookup is unanswered and never displays the old reply", async () => {
  const { registry, setOpen } = setup();
  state.holdSymbols = true;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <OpenProjectSearchPalette target={target} setOpen={setOpen} />
    </RegistryContext.Provider>,
    { router: "/env/thread-a" },
  );
  using _timers = fakeTimers();
  await screen.getByRole("combobox").fill("re");
  await act(() => rs.advanceTimersByTimeAsync(16));
  const older = state.symbolAtoms.get("re");
  if (!older) throw new Error("the first valid symbol search did not start");
  for (const [text, pause] of [
    ["ref", 40],
    ["refr", 60],
    ["refresh", 80],
    ["refresh token", 40],
  ] as const) {
    await screen.getByRole("combobox").fill(text);
    await act(() => rs.advanceTimersByTimeAsync(pause));
  }
  expect([...state.symbolAtoms.keys()]).toEqual(["re"]);
  await act(() => registry.set(older, AsyncResult.success({ ...codeResult, index: readingIndex })));
  expect([...state.symbolAtoms.keys()]).toEqual(["re", "refresh token"]);
  expect(within(screen.container).queryByText("function · src/auth.ts:42")).toBeNull();
  const current = state.symbolAtoms.get("refresh token");
  if (!current) throw new Error("the newest search did not start after the previous reply");
  await act(() => registry.set(current, AsyncResult.success(codeResult)));
  expect(within(screen.container).getByText("function · src/auth.ts:42")).toBeTruthy();
  expect(state.queries.filter(({ kind }) => kind === "symbols")).toHaveLength(2);
});

for (const [progression, rounds] of [
  ["complete", 2],
  ["failed", 2],
  ["never", 12],
] as const) {
  it(`continues only the current provisional search (${progression})`, async () => {
    const { registry, setOpen } = setup();
    state.progression = progression;
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <OpenProjectSearchPalette target={target} setOpen={setOpen} />
      </RegistryContext.Provider>,
      { router: "/env/thread-a" },
    );
    using _timers = fakeTimers();
    await screen.getByRole("combobox").fill("refresh token");
    await act(() => rs.advanceTimersByTimeAsync(16));
    expect(state.rounds).toBe(rounds);
    expect(within(screen.container).getByText("function · src/auth.ts:42")).toBeTruthy();
    const note = within(screen.container).queryByText(
      "Still reading this checkout. More matches may appear.",
    );
    expect(note !== null).toBe(progression !== "complete");
  });
}

it("withdraws the active palette search when filesystem access is lost", async () => {
  const { registry, setOpen } = setup();
  state.holdSymbols = true;
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <OpenProjectSearchPalette target={target} setOpen={setOpen} />
    </RegistryContext.Provider>,
    { router: "/env/thread-a" },
  );
  using _timers = fakeTimers();
  await screen.getByRole("combobox").fill("refresh token");
  await act(() => rs.advanceTimersByTimeAsync(16));
  const old = state.symbolAtoms.get("refresh token");
  const permission = state.permission;
  if (!old || !permission) throw new Error("expected an admitted query");
  await act(() => registry.set(permission, false));
  await act(() => registry.set(old, AsyncResult.success(codeResult)));
  expect(within(screen.container).queryByText("function · src/auth.ts:42")).toBeNull();
  await screen.getByRole("combobox").fill("replacement");
  await act(() => rs.advanceTimersByTimeAsync(16));
  expect([...state.symbolAtoms.keys()]).toEqual(["refresh token"]);
  await act(() => registry.set(permission, true));
  expect([...state.symbolAtoms.keys()]).toEqual(["refresh token", "replacement"]);
  expect(within(screen.container).queryByText("function · src/auth.ts:42")).toBeNull();
});
