import type { BridgeEventStoreConfig } from "../types.js";
import { InMemoryEventStore, type CanonicalEventStore } from "./store.js";
import { NatsEventStore } from "./nats-store.js";
import { NatsJetStreamTransport } from "./nats-transport.js";

export interface EventStoreBundle {
  readonly kind: "memory" | "nats";
  readonly store: CanonicalEventStore;
  close(): Promise<void>;
}

/**
 * 按配置创建事件存储。
 *
 * - 缺省/memory：进程内 store，保持 legacy 行为；
 * - nats：初始化失败直接 reject（由 main 启动失败），不静默回落 memory。
 */
export async function createEventStore(
  config: BridgeEventStoreConfig | undefined,
): Promise<EventStoreBundle> {
  if (config === undefined || config.kind === "memory") {
    return {
      kind: "memory",
      store: new InMemoryEventStore(),
      close: async () => undefined,
    };
  }

  const nats = config.nats;
  if (nats === undefined) {
    throw new Error("DSH_EVENT_STORE=nats 但缺少 NATS 配置");
  }
  const transport = new NatsJetStreamTransport({
    url: nats.url,
    stream: nats.stream,
    subjectPrefix: nats.subjectPrefix,
    headerBucket: nats.headerBucket,
    timeoutMs: nats.timeoutMs,
    duplicateWindowMs: nats.duplicateWindowMs,
    maxReplayEvents: nats.maxReplayEvents,
  });
  const store = new NatsEventStore(transport, {
    writerId: nats.writerId,
    leaseTtlMs: nats.leaseTtlMs,
  });
  try {
    await store.init();
  } catch (error) {
    await store.close().catch(() => undefined);
    throw error;
  }
  return {
    kind: "nats",
    store,
    close: () => store.close(),
  };
}
