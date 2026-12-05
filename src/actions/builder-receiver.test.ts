// apiAction and transportAction run a class-defined definition as written:
// a prototype getter's setting answers, read once, and every hook runs with
// the definition as `this`, so a private field is reachable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { apiAction, configureApi, _resetApiConfigForTest } from "./api.js";
import type { ApiDecodeContext } from "./api.js";
import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry, getActionLog, subscribe } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { configureTransport, transportAction, _resetTransportForTest } from "./transport.js";
import type { TransportCommand } from "./transport.js";
import type { ActionInstance, RequestSpec } from "./types.js";

const SECRET = "hunter2";

function seenInstances(): { all: ActionInstance[]; stop: () => void } {
  const all: ActionInstance[] = [];
  const stop = subscribe((i) => all.push(i));
  return { all, stop };
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});

afterEach(() => {
  _resetApiConfigForTest();
  _resetTransportForTest();
  vi.restoreAllMocks();
});

describe("apiAction with a class-defined definition", () => {
  class ChangePassword {
    readonly name = "test.receiver.api";
    readonly error = false as const;
    readonly #base: string = "/account";
    readonly seen: string[] = [];
    // A private read throws unless the getter runs on the definition.
    get sensitive(): true {
      if (this.#base === "") {
        throw new Error("no base");
      }
      return true;
    }
    request(password: string): RequestSpec {
      return { method: "POST", path: `${this.#base}/password`, body: { password } };
    }
    decode(data: unknown, ctx: ApiDecodeContext): string {
      this.seen.push(`decode ${String(ctx.status)} ${this.#base}`);
      return JSON.stringify(data);
    }
    onSuccess(result: string): void {
      this.seen.push(`success ${result} ${this.#base}`);
    }
    onSettled(): void {
      this.seen.push(`settled ${this.#base}`);
    }
  }

  it("keeps the arguments out of the registry and calls every hook on the definition", async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response('{"ok":1}', { status: 200 })));
    configureApi({ fetchFn });
    const def = new ChangePassword();
    const { all, stop } = seenInstances();
    const outcome = await apiAction<string, string>(def).dispatch(SECRET).outcome;
    stop();
    expect(outcome).toMatchObject({ status: "success", value: '{"ok":1}' });
    expect(def.seen).toEqual([
      "decode 200 /account",
      'success {"ok":1} /account',
      "settled /account",
    ]);
    expect(all.map((i) => i.status)).toEqual(["pending", "success"]);
    for (const i of [...all, ...getActionLog()]) {
      expect(i).not.toHaveProperty("args");
      expect(i.sensitive).toBe(true);
    }
    expect(JSON.stringify([...all, ...getActionLog()])).not.toContain(SECRET);
  });

  it("reads decode and decodeError once each, when the action is built", async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response("{}", { status: 200 })));
    configureApi({ fetchFn });
    let decodeReads = 0;
    let decodeErrorReads = 0;
    const def = {
      name: "test.receiver.api-reads",
      error: false as const,
      request: (): RequestSpec => ({ method: "GET", path: "/items" }),
      get decode() {
        decodeReads++;
        return (): string => "decoded";
      },
      get decodeError() {
        decodeErrorReads++;
        return (): undefined => undefined;
      },
    };
    const action = apiAction<void, string>(def);
    await action.dispatch().outcome;
    await action.dispatch().outcome;
    expect({ decodeReads, decodeErrorReads }).toEqual({ decodeReads: 1, decodeErrorReads: 1 });
  });
});

describe("transportAction with a class-defined definition", () => {
  class Rename {
    readonly name = "test.receiver.transport";
    readonly error = false as const;
    readonly #type: string = "rename";
    readonly seen: string[] = [];
    get sensitive(): true {
      if (this.#type === "") {
        throw new Error("no type");
      }
      return true;
    }
    command(to: string): TransportCommand {
      return { type: this.#type, to };
    }
    onSuccess(): void {
      this.seen.push(`success ${this.#type}`);
    }
  }

  it("keeps the arguments out of the registry and calls every hook on the definition", async () => {
    const send = vi.fn(() => Promise.resolve({ ok: true, status: 202 }));
    configureTransport(send);
    const def = new Rename();
    const { all, stop } = seenInstances();
    const outcome = await transportAction<string>(def).dispatch(SECRET).outcome;
    stop();
    expect(outcome.status).toBe("success");
    expect(send).toHaveBeenCalledWith({ type: "rename", to: SECRET }, expect.anything());
    expect(def.seen).toEqual(["success rename"]);
    expect(all.map((i) => i.status)).toEqual(["pending", "success"]);
    for (const i of [...all, ...getActionLog()]) {
      expect(i).not.toHaveProperty("args");
      expect(i.sensitive).toBe(true);
    }
  });
});

// A hook's own `call` property replaces Function.prototype.call when the
// library reads it off the hook, so this one throws if it is ever used.
function withOwnCall<F extends object>(fn: F): F {
  Object.defineProperty(fn, "call", {
    value: () => {
      throw new Error("own call ran");
    },
  });
  return fn;
}

describe("a hook with its own call property", () => {
  it("still runs apiAction's request and onSuccess with the definition as this", async () => {
    const fetchFn = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response("{}", { status: 200 })),
    );
    configureApi({ fetchFn });
    const def = {
      name: "test.receiver.own-call.api",
      error: false as const,
      base: "/account",
      seen: [] as string[],
      request: withOwnCall(function (this: { base: string }, id: string): RequestSpec {
        return { method: "GET", path: `${this.base}/${id}` };
      }),
      onSuccess: withOwnCall(function (this: { base: string; seen: string[] }): void {
        this.seen.push(`success ${this.base}`);
      }),
    };
    const outcome = await apiAction<string, unknown>(def).dispatch("7").outcome;
    expect(outcome.status).toBe("success");
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("/account/7");
    expect(def.seen).toEqual(["success /account"]);
  });

  it("still runs transportAction's command with the definition as this", async () => {
    const send = vi.fn(() => Promise.resolve({ ok: true, status: 202 }));
    configureTransport(send);
    const def = {
      name: "test.receiver.own-call.transport",
      error: false as const,
      kind: "rename",
      command: withOwnCall(function (this: { kind: string }, to: string): TransportCommand {
        return { type: this.kind, to };
      }),
    };
    const outcome = await transportAction<string>(def).dispatch("b").outcome;
    expect(outcome.status).toBe("success");
    expect(send).toHaveBeenCalledWith({ type: "rename", to: "b" }, expect.anything());
  });
});
