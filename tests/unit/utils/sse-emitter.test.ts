import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { SseEventBus, type SseRedisClient } from "../../../src/utils/sse-emitter.js";

class FakeRedisNetwork {
  private readonly subscribers = new Map<string, Set<FakeRedisClient>>();

  add(channel: string, client: FakeRedisClient): void {
    const clients = this.subscribers.get(channel) ?? new Set<FakeRedisClient>();
    clients.add(client);
    this.subscribers.set(channel, clients);
  }

  remove(client: FakeRedisClient): void {
    for (const clients of this.subscribers.values()) clients.delete(client);
  }

  publish(channel: string, message: string): number {
    const clients = this.subscribers.get(channel) ?? new Set<FakeRedisClient>();
    for (const client of clients) client.deliver(channel, message);
    return clients.size;
  }
}

class FakeRedisClient extends EventEmitter implements SseRedisClient {
  constructor(private readonly network: FakeRedisNetwork) {
    super();
  }

  async subscribe(channel: string): Promise<number> {
    this.network.add(channel, this);
    return 1;
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.network.publish(channel, message);
  }

  disconnect(): void {
    this.network.remove(this);
  }

  deliver(channel: string, message: string): void {
    this.emit("message", channel, message);
  }
}

describe("organization-scoped SSE Redis fanout", () => {
  it("delivers to another API process once and never crosses organization boundaries", () => {
    const network = new FakeRedisNetwork();
    const first = new SseEventBus(() => new FakeRedisClient(network), "api-blue");
    const second = new SseEventBus(() => new FakeRedisClient(network), "api-green");
    first.start();
    second.start();

    const orgA = "11111111-1111-4111-8111-111111111111";
    const orgB = "22222222-2222-4222-8222-222222222222";
    const firstOrgA = vi.fn();
    const secondOrgA = vi.fn();
    const secondOrgB = vi.fn();
    first.on(`org:${orgA}`, firstOrgA);
    second.on(`org:${orgA}`, secondOrgA);
    second.on(`org:${orgB}`, secondOrgB);

    first.emitOrgEvent(orgA, "session.checkin", { employeeId: "employee-a" });

    expect(firstOrgA).toHaveBeenCalledTimes(1);
    expect(secondOrgA).toHaveBeenCalledTimes(1);
    expect(secondOrgA).toHaveBeenCalledWith(expect.objectContaining({
      type: "session.checkin",
      payload: { employeeId: "employee-a" },
      ts: expect.any(String),
    }));
    expect(secondOrgB).not.toHaveBeenCalled();

    first.stop();
    second.stop();
  });

  it("keeps local delivery immediate and non-throwing if Redis publish fails", async () => {
    const publishError = vi.fn();
    const failedClient: SseRedisClient = {
      on: () => failedClient,
      subscribe: async () => 1,
      publish: async () => { throw new Error("Redis unavailable"); },
      disconnect: vi.fn(),
    };
    const bus = new SseEventBus(() => failedClient, "api-blue");
    bus.start(publishError);
    const local = vi.fn();
    bus.on("org:org-a", local);

    expect(() => bus.emitOrgEvent("org-a", "expense.created", { expenseId: "expense-1" })).not.toThrow();
    expect(local).toHaveBeenCalledTimes(1);
    expect(local).toHaveBeenCalledWith(expect.objectContaining({ type: "expense.created" }));
    expect(publishError).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(publishError).toHaveBeenCalledWith(expect.objectContaining({ message: "Redis unavailable" })));
    bus.stop();
  });

  it("refreshes connected org streams after the Redis subscriber recovers", () => {
    const network = new FakeRedisNetwork();
    const clients: FakeRedisClient[] = [];
    const bus = new SseEventBus(() => {
      const client = new FakeRedisClient(network);
      clients.push(client);
      return client;
    }, "api-blue");
    bus.start();
    const orgA = vi.fn();
    bus.on("org:org-a", orgA);

    clients[1]!.emit("reconnecting", 100);
    clients[1]!.emit("ready");

    expect(orgA).toHaveBeenCalledTimes(1);
    expect(orgA).toHaveBeenCalledWith(expect.objectContaining({
      type: "system.refresh",
      payload: { reason: "redis_subscriber_recovered" },
    }));
    bus.stop();
  });
});
