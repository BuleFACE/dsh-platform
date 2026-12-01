import { describe, expect, it, vi } from "vitest";
import { RunSupervisor, type RunSink } from "./run-supervisor.js";

function sink(): RunSink {
  return { write: vi.fn() };
}

describe("RunSupervisor", () => {
  it("starts a run and rejects duplicate starts", () => {
    const supervisor = new RunSupervisor();
    expect(supervisor.start("run-1")).toEqual({
      runId: "run-1",
      state: "running",
      hasSink: false,
    });
    expect(() => supervisor.start("run-1")).toThrowError(/from running to running/);
  });

  it("detaching HTTP removes only the sink and never cancels the run", () => {
    const supervisor = new RunSupervisor();
    const runSink = sink();
    supervisor.start("run-1");
    const dispose = supervisor.attachSink("run-1", runSink);

    expect(supervisor.detachHttp("run-1")).toEqual({
      runId: "run-1",
      state: "detached",
      hasSink: false,
    });
    expect(supervisor.getState("run-1")).toBe("detached");
    expect(supervisor.getState("run-1")).not.toBe("cancelling");
    expect(() => dispose()).not.toThrow();
    expect(supervisor.detachHttp("run-1").state).toBe("detached");
  });

  it("generic sink detachment leaves running and detached states unchanged", () => {
    const supervisor = new RunSupervisor();
    const runSink = sink();
    supervisor.start("run-1");
    supervisor.attachSink("run-1", runSink);

    supervisor.detachSink("run-1", runSink);
    expect(supervisor.get("run-1")).toMatchObject({ state: "running", hasSink: false });

    supervisor.detachHttp("run-1");
    supervisor.attachSink("run-1", runSink);
    expect(supervisor.getState("run-1")).toBe("running");
    supervisor.detachHttp("run-1");
    supervisor.detachSink("run-1");
    expect(supervisor.getState("run-1")).toBe("detached");
  });

  it("attaching a replacement sink resumes a detached run and stale cleanup cannot remove it", () => {
    const supervisor = new RunSupervisor();
    const first = sink();
    const second = sink();
    supervisor.start("run-1");
    const disposeFirst = supervisor.attachSink("run-1", first);
    supervisor.detachHttp("run-1");

    const disposeSecond = supervisor.attachSink("run-1", second);
    expect(supervisor.get("run-1")).toEqual({
      runId: "run-1",
      state: "running",
      hasSink: true,
    });
    disposeFirst();
    expect(supervisor.get("run-1").hasSink).toBe(true);
    disposeSecond();
    expect(supervisor.get("run-1").hasSink).toBe(false);
  });

  it("requires an explicit cancel before entering cancelling", () => {
    const supervisor = new RunSupervisor();
    supervisor.start("run-1");
    supervisor.detachHttp("run-1");

    expect(supervisor.cancel("run-1").state).toBe("cancelling");
    expect(supervisor.cancel("run-1").state).toBe("cancelling");
    expect(supervisor.finish("run-1").state).toBe("finished");
    expect(supervisor.cancel("run-1").state).toBe("finished");
  });

  it("allows cancellation to settle as failed", () => {
    const supervisor = new RunSupervisor();
    supervisor.start("run-1");
    supervisor.cancel("run-1");
    expect(supervisor.fail("run-1").state).toBe("failed");
  });

  it("makes repeated finish and fail terminal operations idempotent", () => {
    const supervisor = new RunSupervisor();
    supervisor.start("finished-run");
    expect(supervisor.finish("finished-run").state).toBe("finished");
    expect(supervisor.finish("finished-run").state).toBe("finished");

    supervisor.start("failed-run");
    expect(supervisor.fail("failed-run").state).toBe("failed");
    expect(supervisor.fail("failed-run").state).toBe("failed");
  });

  it("rejects illegal terminal transitions and operations on unknown runs", () => {
    const supervisor = new RunSupervisor();
    supervisor.start("finished-run");
    supervisor.finish("finished-run");
    expect(() => supervisor.fail("finished-run")).toThrowError(/from finished to failed/);
    expect(() => supervisor.attachSink("finished-run", sink())).toThrowError(
      /from finished to running/,
    );

    supervisor.start("failed-run");
    supervisor.fail("failed-run");
    expect(() => supervisor.finish("failed-run")).toThrowError(/from failed to finished/);

    expect(() => supervisor.finish("missing")).toThrowError(/does not exist/);
    try {
      supervisor.finish("missing");
    } catch (error) {
      expect(error).toMatchObject({ code: "RUN_NOT_FOUND", runId: "missing" });
    }
  });

  it("keeps cancelling unchanged when HTTP disconnects", () => {
    const supervisor = new RunSupervisor();
    supervisor.start("run-1");
    supervisor.attachSink("run-1", sink());
    supervisor.cancel("run-1");

    expect(supervisor.detachHttp("run-1")).toMatchObject({
      state: "cancelling",
      hasSink: false,
    });
  });
});
