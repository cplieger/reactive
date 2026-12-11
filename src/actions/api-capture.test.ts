import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { notifyError } from "./notifier.js";

const busy = () => Promise.resolve(new Response("slow down", { status: 429 }));
const ok = () => Promise.resolve(new Response("{}", { status: 200 }));
const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

interface Sent {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Promise<string>;
}

/** A fetchFn that records each send and answers `answers[i]`, then 200. */
function recorder(...answers: (() => Promise<Response>)[]) {
  const sent: Sent[] = [];
  const fetchFn = vi.fn<typeof fetch>((url, init) => {
    // `new Response` copies a body synchronously, so this is the body as it left.
    sent.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: new Response(init?.body).text(),
    });
    return (answers[sent.length - 1] ?? ok)();
  });
  return { sent, fetchFn };
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.mocked(notifyError).mockClear();
});

afterEach(() => {
  _resetApiConfigForTest();
  document.querySelector("base[data-test]")?.remove();
  vi.restoreAllMocks();
});

describe("apiAction — every send of an unkeyed write is the request built at dispatch", () => {
  it("an automatic retry sends the draft as it was, not as edited during the backoff", async () => {
    const draft = { text: "A" };
    const { sent, fetchFn } = recorder(() => {
      draft.text = "B";
      return busy();
    });
    configureApi({ fetchFn });
    await apiAction<{ text: string }>({
      name: "capture.draft",
      request: (d) => ({ method: "POST", path: "/notes", body: { text: d.text } }),
      retry: { count: 1, delay: 20 },
      retryable: () => true,
    }).dispatch(draft).outcome;
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(await Promise.all(sent.map((s) => s.body))).toEqual(['{"text":"A"}', '{"text":"A"}']);
  });

  it("the notification's Retry sends the first token, not the one selected since", async () => {
    const { sent, fetchFn } = recorder(busy);
    let token = "token-a";
    configureApi({
      fetchFn,
      prepareHeaders: (h) => {
        h.set("Authorization", token);
      },
    });
    await apiAction<string>({
      name: "capture.token",
      request: (id) => ({ method: "POST", path: `/rows/${id}`, body: {} }),
      retryable: () => true,
      error: "Failed",
    }).dispatch("a").outcome;
    token = "token-b";
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(sent.map((s) => s.headers.get("Authorization"))).toEqual(["token-a", "token-a"]);
    expect(sent.map((s) => s.url)).toEqual([sent[0]?.url, sent[0]?.url]);
  });

  it("the Retry of a relative path goes to the URL the first send resolved, after the page base moved", async () => {
    const { sent, fetchFn } = recorder(busy);
    configureApi({ fetchFn });
    const first = new URL("rows/1", document.baseURI).href;
    await apiAction<string>({
      name: "capture.base",
      request: () => ({ method: "POST", path: "rows/1", body: {} }),
      retryable: () => true,
      error: "Failed",
    }).dispatch("a").outcome;
    const base = document.createElement("base");
    base.dataset["test"] = "";
    base.href = "/elsewhere/";
    document.head.append(base);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(sent.map((s) => s.url)).toEqual([first, first]);
  });

  it("two dispatches whose prepareHeaders share one Headers each send their own headers", async () => {
    const { sent, fetchFn } = recorder();
    const shared = new Headers();
    configureApi({
      fetchFn,
      prepareHeaders: (_h, { spec }) => {
        shared.set("X-Row", spec.path);
        return shared;
      },
    });
    const save = apiAction<string>({
      name: "capture.shared",
      request: (id) => ({ method: "POST", path: `/rows/${id}`, body: {} }),
    });
    const a = save.dispatch("a").outcome;
    const b = save.dispatch("b").outcome;
    await Promise.all([a, b]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(sent.map((s) => [s.url.endsWith(`/rows/a`), s.headers.get("X-Row")])).toEqual([
      [true, "/rows/a"],
      [false, "/rows/b"],
    ]);
  });

  it("sends a rawBody's bytes as they were at dispatch when the caller edits them during an async prepareHeaders", async () => {
    const { sent, fetchFn } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    configureApi({
      fetchFn,
      prepareHeaders: async () => {
        await gate;
        return undefined;
      },
    });
    const bytes = new TextEncoder().encode("AAA");
    const pending = apiAction<string>({
      name: "capture.raw",
      request: () => ({ method: "POST", path: "/blob", rawBody: bytes }),
    }).dispatch("a").outcome;
    bytes.fill(66);
    release();
    await pending;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await sent[0]?.body).toBe("AAA");
  });

  it("replays a multipart body byte for byte, under the Content-Type of its first send", async () => {
    const { sent, fetchFn } = recorder(busy);
    configureApi({ fetchFn });
    const form = new FormData();
    form.append("tag", "a");
    form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }));
    await apiAction<FormData>({
      name: "capture.multipart",
      request: (f) => ({ method: "POST", path: "/upload", rawBody: f }),
      retryable: () => true,
      error: "Failed",
    }).dispatch(form).outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    const [first, second] = await Promise.all(sent.map((s) => s.body));
    const types = sent.map((s) => s.headers.get("Content-Type"));
    expect(types[0]).toMatch(/^multipart\/form-data; ?boundary=/);
    expect(types[1]).toBe(types[0]);
    expect(second).toBe(first);
    expect(first).toContain("hello");
    const parsed = await new Response(first, {
      headers: { "Content-Type": types[0] ?? "" },
    }).formData();
    const file = parsed.get("file");
    expect(file instanceof File && [file.name, await file.text()]).toEqual(["note.txt", "hello"]);
  });
});
