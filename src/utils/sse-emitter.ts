import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { getRedisConnectionOptions } from "../config/redis.js";

const SSE_REDIS_CHANNEL = "fieldtrack:sse:org-events:v1";

export interface SseOrgEvent {
  type: string;
  payload: Record<string, unknown>;
  ts: string;
}

interface DistributedSseEvent extends SseOrgEvent {
  orgId: string;
  origin: string;
}

export interface SseRedisClient {
  on(event: "message", listener: (channel: string, message: string) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "reconnecting", listener: (delay: number) => void): this;
  on(event: "ready", listener: () => void): this;
  subscribe(channel: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
  disconnect(): void;
}

export type SseRedisClientFactory = () => SseRedisClient;

function createRedisClient(): SseRedisClient {
  return new Redis(getRedisConnectionOptions());
}

function parseDistributedEvent(message: string): DistributedSseEvent | null {
  try {
    const value: unknown = JSON.parse(message);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const candidate = value as Record<string, unknown>;
    if (
      typeof candidate.orgId !== "string" || candidate.orgId.length === 0 ||
      typeof candidate.origin !== "string" || typeof candidate.type !== "string" ||
      typeof candidate.ts !== "string" || typeof candidate.payload !== "object" ||
      candidate.payload === null || Array.isArray(candidate.payload)
    ) return null;
    return candidate as unknown as DistributedSseEvent;
  } catch {
    return null;
  }
}

/**
 * Organization-scoped event bus for Server-Sent Events.
 *
 * Local clients receive events immediately. Redis pub/sub forwards events to
 * other API processes so clients connected to a different blue/green slot are
 * not stranded on a process-local EventEmitter.
 *
 * Events are scoped by organization_id so each client only receives
 * events for its own org.
 *
 * Supported event types:
 *   "session.checkin"   — a new attendance session opened
 *   "session.checkout"  — an attendance session closed
 *   "expense.created"   — a new expense submitted
 *   "expense.status"    — an expense status changed (approved/rejected)
 */
export class SseEventBus extends EventEmitter {
  private publisher?: SseRedisClient;
  private subscriber?: SseRedisClient;
  private onRedisError: (error: Error) => void = () => undefined;
  private subscriberNeedsRefresh = false;

  constructor(
    private readonly redisClientFactory: SseRedisClientFactory = createRedisClient,
    private readonly instanceId: string = randomUUID(),
  ) {
    super();
    // Allow many concurrent SSE clients per org without triggering the
    // default Node.js MaxListenersExceededWarning.
    this.setMaxListeners(500);
  }

  /** Start best-effort cross-process fanout without blocking API startup. */
  start(onRedisError: (error: Error) => void = () => undefined): void {
    if (this.publisher || this.subscriber) return;
    this.onRedisError = onRedisError;

    const publisher = this.redisClientFactory();
    const subscriber = this.redisClientFactory();
    this.publisher = publisher;
    this.subscriber = subscriber;
    this.subscriberNeedsRefresh = true;

    publisher.on("error", onRedisError);
    subscriber.on("error", onRedisError);
    subscriber.on("reconnecting", () => {
      this.subscriberNeedsRefresh = true;
    });
    subscriber.on("ready", () => {
      if (!this.subscriberNeedsRefresh) return;
      this.subscriberNeedsRefresh = false;
      this.refreshConnectedOrganizations();
    });
    subscriber.on("message", (channel, message) => {
      if (channel !== SSE_REDIS_CHANNEL) return;
      const event = parseDistributedEvent(message);
      // The originating process already delivered this event synchronously.
      if (!event || event.origin === this.instanceId) return;
      this.emit(`org:${event.orgId}`, {
        type: event.type,
        payload: event.payload,
        ts: event.ts,
      } satisfies SseOrgEvent);
    });

    void subscriber.subscribe(SSE_REDIS_CHANNEL).catch(onRedisError);
  }

  /** Stop Redis connections during graceful Fastify shutdown. */
  stop(): void {
    this.publisher?.disconnect();
    this.subscriber?.disconnect();
    this.publisher = undefined;
    this.subscriber = undefined;
    this.subscriberNeedsRefresh = false;
  }

  private refreshConnectedOrganizations(): void {
    const event: SseOrgEvent = {
      type: "system.refresh",
      payload: { reason: "redis_subscriber_recovered" },
      ts: new Date().toISOString(),
    };
    for (const channel of this.eventNames()) {
      if (typeof channel === "string" && channel.startsWith("org:")) this.emit(channel, event);
    }
  }

  /** Emit an event scoped to a specific organization. */
  emitOrgEvent(
    orgId: string,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    const event: SseOrgEvent = { type, payload, ts: new Date().toISOString() };
    this.emit(`org:${orgId}`, event);

    if (this.publisher) {
      const distributed: DistributedSseEvent = { ...event, orgId, origin: this.instanceId };
      // Redis outages must not turn a committed API write into a request error.
      void this.publisher.publish(SSE_REDIS_CHANNEL, JSON.stringify(distributed)).catch((error: unknown) => {
        this.onRedisError(error instanceof Error ? error : new Error(String(error)));
      });
    }
  }
}

export const sseEventBus = new SseEventBus();
