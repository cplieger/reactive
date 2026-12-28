import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";
import { accountHintOf } from "./request.js";

// docs/transport.md "The account", run as written there.

const WIRE = "3.4";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

interface Draft {
  readonly body: { readonly text: string };
}
interface View {
  readonly expect: string;
}

const decodeNote = (v: unknown): unknown => v;

const send = (draft: Draft, view: View) =>
  clientRequest(
    {
      method: "POST",
      wire: WIRE,
      path: "/api/notes",
      operation: "notes.create",
      route: "POST /api/notes",
      body: { kind: "json", value: draft.body },
      answers: { 201: { body: "json" } },
      codes: ["account_mismatch"],
      noEffect: ["account_mismatch"],
      preLookup: ["account_mismatch"],
      replay: { windowMs: 60_000 },
    },
    decodeNote,
    { expect: view.expect },
  );

describe("the documented account read", () => {
  it("fills the view with the read's data and its unquoted Account-Hint", async () => {
    configureClient({
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ text: "hi" }), {
            headers: {
              "Content-Type": "application/json",
              "Wire-Version": WIRE,
              "Account-Hint": '"ada"',
            },
          }),
        ),
    });
    const readSpec: EndpointSpec = {
      method: "GET",
      wire: WIRE,
      path: "/api/notes/a",
      operation: "notes.get",
      route: "GET /api/notes/{id}",
      answers: { 200: { body: "json" } },
      codes: [],
      noEffect: [],
      preLookup: [],
    };
    let view: { readonly note?: unknown; readonly expect: string } = { expect: "" };
    const read = await clientRequest(readSpec, decodeNote);
    if (read.ok) {
      view = { note: read.data, expect: accountHintOf(read.headers) ?? "" };
    }
    expect(view).toEqual({ note: { text: "hi" }, expect: "ada" });
  });
});

describe("the documented account mismatch", () => {
  const mismatch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          code: "account_mismatch",
          message: "m",
          remediation: "r",
          request_id: "q",
        }),
        { status: 409, headers: { "Content-Type": "application/json", "Wire-Version": WIRE } },
      ),
    );

  it.each([
    ["after both refusals", false],
    ["between the two refusals", true],
  ])("re-reads once and replays no write when the re-read ends %s", async (_name, between) => {
    const answers: (() => void)[] = [];
    const fetchFn = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve, reject) =>
          answers.push(() => {
            mismatch().then(resolve, reject);
          }),
        ),
    );
    configureClient({ fetchFn });
    let view: View & { suspended?: boolean } = { expect: "ada" };
    let finish!: () => void;
    const reload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            view = { expect: "bob" };
            resolve();
          };
        }),
    );
    let reread: Promise<void> | undefined;
    function onAccountMismatch(from: View): Promise<void> {
      if (from !== view) {
        return Promise.resolve(); // already replaced
      }
      view.suspended = true;
      return (reread ??= reload().finally(() => (reread = undefined)));
    }
    const write = async (draft: Draft) => {
      const from = view;
      const res = await send(draft, from);
      if (!res.ok && res.failure === "http" && res.code === "account_mismatch") {
        await onAccountMismatch(from);
      }
    };
    const first = write({ body: { text: "one" } });
    const second = write({ body: { text: "two" } });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    answers[0]?.();
    await vi.waitFor(() => {
      expect(reload).toHaveBeenCalledTimes(1);
    });
    if (between) {
      finish();
      await first;
    }
    answers[1]?.();
    if (!between) {
      await new Promise((r) => setTimeout(r, 0));
      finish();
    }
    await Promise.all([first, second]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(view).toEqual({ expect: "bob" });
  });
});
