export type RunState =
  | "created"
  | "running"
  | "detached"
  | "cancelling"
  | "finished"
  | "failed";

export interface RunSink {
  write(event: unknown): void | Promise<void>;
}

export interface RunSnapshot {
  readonly runId: string;
  readonly state: RunState;
  readonly hasSink: boolean;
}

export type RunSupervisorErrorCode = "RUN_NOT_FOUND" | "RUN_STATE_TRANSITION";

export class RunSupervisorError extends Error {
  readonly code: RunSupervisorErrorCode;
  readonly runId: string;
  readonly from?: RunState;
  readonly to?: RunState;

  constructor(
    code: RunSupervisorErrorCode,
    runId: string,
    message: string,
    from?: RunState,
    to?: RunState,
  ) {
    super(message);
    this.name = "RunSupervisorError";
    this.code = code;
    this.runId = runId;
    this.from = from;
    this.to = to;
  }
}

interface RunRecord {
  state: RunState;
  sink?: RunSink;
}

function requireRunId(runId: unknown): asserts runId is string {
  if (typeof runId !== "string" || runId.length === 0) {
    throw new TypeError("runId must be a non-empty string");
  }
}

function requireSink(sink: unknown): asserts sink is RunSink {
  if (typeof sink !== "object" || sink === null || typeof (sink as RunSink).write !== "function") {
    throw new TypeError("sink.write must be a function");
  }
}

/** Owns run lifecycle independently from the lifetime of an HTTP event sink. */
export class RunSupervisor {
  private readonly runs = new Map<string, RunRecord>();

  start(runId: string): RunSnapshot {
    requireRunId(runId);
    const existing = this.runs.get(runId);
    if (existing !== undefined) {
      throw this.transitionError(runId, existing.state, "running", "start");
    }
    const record: RunRecord = { state: "running" };
    this.runs.set(runId, record);
    return this.snapshot(runId, record);
  }

  attachSink(runId: string, sink: RunSink): () => void {
    requireRunId(runId);
    requireSink(sink);
    const record = this.requireRun(runId);
    if (record.state === "finished" || record.state === "failed") {
      throw this.transitionError(runId, record.state, "running", "attachSink");
    }
    record.sink = sink;
    if (record.state === "detached") record.state = "running";

    return () => {
      if (record.sink === sink) record.sink = undefined;
    };
  }

  detachSink(runId: string, sink?: RunSink): void {
    requireRunId(runId);
    if (sink !== undefined) requireSink(sink);
    const record = this.requireRun(runId);
    if (sink === undefined || record.sink === sink) record.sink = undefined;
  }

  detachHttp(runId: string): RunSnapshot {
    requireRunId(runId);
    const record = this.requireRun(runId);
    record.sink = undefined;
    if (record.state === "running") record.state = "detached";
    return this.snapshot(runId, record);
  }

  cancel(runId: string): RunSnapshot {
    requireRunId(runId);
    const record = this.requireRun(runId);
    if (record.state === "finished" || record.state === "failed" || record.state === "cancelling") {
      return this.snapshot(runId, record);
    }
    if (record.state !== "running" && record.state !== "detached") {
      throw this.transitionError(runId, record.state, "cancelling", "cancel");
    }
    record.state = "cancelling";
    return this.snapshot(runId, record);
  }

  finish(runId: string): RunSnapshot {
    requireRunId(runId);
    const record = this.requireRun(runId);
    if (record.state === "finished") return this.snapshot(runId, record);
    if (record.state === "failed") {
      throw this.transitionError(runId, record.state, "finished", "finish");
    }
    if (record.state !== "running" && record.state !== "detached" && record.state !== "cancelling") {
      throw this.transitionError(runId, record.state, "finished", "finish");
    }
    record.state = "finished";
    return this.snapshot(runId, record);
  }

  fail(runId: string): RunSnapshot {
    requireRunId(runId);
    const record = this.requireRun(runId);
    if (record.state === "failed") return this.snapshot(runId, record);
    if (record.state === "finished") {
      throw this.transitionError(runId, record.state, "failed", "fail");
    }
    if (record.state !== "running" && record.state !== "detached" && record.state !== "cancelling") {
      throw this.transitionError(runId, record.state, "failed", "fail");
    }
    record.state = "failed";
    return this.snapshot(runId, record);
  }

  getState(runId: string): RunState {
    requireRunId(runId);
    return this.requireRun(runId).state;
  }

  get(runId: string): RunSnapshot {
    requireRunId(runId);
    return this.snapshot(runId, this.requireRun(runId));
  }

  private requireRun(runId: string): RunRecord {
    const record = this.runs.get(runId);
    if (record === undefined) {
      throw new RunSupervisorError(
        "RUN_NOT_FOUND",
        runId,
        `run ${runId} does not exist`,
      );
    }
    return record;
  }

  private snapshot(runId: string, record: RunRecord): RunSnapshot {
    return Object.freeze({
      runId,
      state: record.state,
      hasSink: record.sink !== undefined,
    });
  }

  private transitionError(
    runId: string,
    from: RunState,
    to: RunState,
    operation: string,
  ): RunSupervisorError {
    return new RunSupervisorError(
      "RUN_STATE_TRANSITION",
      runId,
      `cannot ${operation} run ${runId} from ${from} to ${to}`,
      from,
      to,
    );
  }
}
