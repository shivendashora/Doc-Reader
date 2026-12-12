import { createClient } from "redis";
import { config } from "./config.js";

const makeClient = (url: string) => createClient({ url });
type RedisClient = ReturnType<typeof makeClient>;

const truncate = (s: string, max = 500) => (s.length > max ? `${s.slice(0, max)}... (${s.length} chars)` : s);

export type MessageHandler = (channel: string, data: unknown) => unknown | Promise<unknown>;

/**
 * Listens on one Redis channel and publishes to another.
 *
 * Each message received on `listenChannel` is decoded (JSON if possible) and
 * passed to `handler(channel, data)`. If the handler returns something other
 * than null/undefined, it is published to `publishChannel`.
 * Redis needs a dedicated connection for subscribing, so two clients are used.
 */
export class RedisPubSubService {
  private readonly publisher: RedisClient;
  private readonly subscriber: RedisClient;
  private readonly handler: MessageHandler;
  private listening = false;

  constructor(
    readonly listenChannel: string,
    readonly publishChannel: string,
    handler?: MessageHandler,
    readonly redisUrl: string = config.redisUrl,
  ) {
    this.handler = handler ?? this.defaultHandler;
    this.publisher = makeClient(redisUrl);
    this.subscriber = makeClient(redisUrl);
    for (const client of [this.publisher, this.subscriber]) {
      client.on("error", (err: Error) => console.error(`Redis error: ${err.message}`));
    }
  }

  async connect(): Promise<this> {
    try {
      await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
      await this.publisher.ping();
      console.log(`Connected to Redis at ${this.redisUrl}`);
      return this;
    } catch (e) {
      console.error(`Error connecting to Redis at ${this.redisUrl}: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
  }

  /** Publish a message (non-strings are sent as JSON). Returns the subscriber count. */
  async publish(message: unknown, channel: string = this.publishChannel): Promise<number> {
    const payload = typeof message === "string" ? message : JSON.stringify(message);
    const receivers = await this.publisher.publish(channel, payload);
    console.log(`Published to '${channel}' (${receivers} subscriber(s)): ${truncate(payload)}`);
    return receivers;
  }

  private static decode(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  /** Echo handler: pass your own `handler` for real processing. */
  defaultHandler: MessageHandler = (channel, data) => ({ source_channel: channel, received: data });

  private async handleMessage(raw: string, channel: string): Promise<void> {
    const data = RedisPubSubService.decode(raw);
    console.log(`Received on '${channel}': ${truncate(raw)}`);
    try {
      const result = await this.handler(channel, data);
      if (result !== undefined && result !== null) await this.publish(result);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      console.error(`Error handling message from '${channel}': ${error}`);
      await this.publish({ error, source_channel: channel, received: data }).catch(() => {});
    }
  }

  /** Subscribe and process messages in the background until stop()/close(). */
  async listen(): Promise<void> {
    await this.subscriber.subscribe(this.listenChannel, (message: string, channel: string) => {
      void this.handleMessage(message, channel);
    });
    this.listening = true;
    console.log(`Listening on '${this.listenChannel}', publishing to '${this.publishChannel}'`);
  }

  async stop(): Promise<void> {
    if (!this.listening) return;
    await this.subscriber.unsubscribe(this.listenChannel);
    this.listening = false;
  }

  async close(): Promise<void> {
    await this.stop();
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
    console.log("Redis connection closed");
  }
}
