// Redis pub/sub link to doc-reader-pipeline: publishes requests on one channel
// and hands every response from the other channel to a handler.
import "dotenv/config";
import { createClient } from "redis";
import { asPipelineResponse, type PipelineRequest, type PipelineResponse } from "./pipeline-protocol.js";

export const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379/0";
export const REQUEST_CHANNEL = process.env.PIPELINE_REQUEST_CHANNEL ?? "doc-reader:requests";
export const RESPONSE_CHANNEL = process.env.PIPELINE_RESPONSE_CHANNEL ?? "doc-reader:responses";

type RedisClient = ReturnType<typeof createClient>;
export type ResponseHandler = (response: PipelineResponse) => void | Promise<void>;

/** Raised when a request reaches no pipeline worker (pub/sub does not queue messages). */
export class PipelineUnavailableError extends Error {
  constructor() {
    super("The document pipeline is not running (no subscriber on the request channel).");
  }
}

const truncate = (s: string, max = 500) => (s.length > max ? `${s.slice(0, max)}... (${s.length} chars)` : s);

class PipelineClient {
  // Redis needs a dedicated connection for subscribing, so two clients are used.
  private readonly publisher: RedisClient = createClient({ url: REDIS_URL });
  private readonly subscriber: RedisClient = createClient({ url: REDIS_URL });
  private handler: ResponseHandler = () => {};

  constructor() {
    for (const client of [this.publisher, this.subscriber]) {
      client.on("error", (err: Error) => console.error(`[pipeline] Redis error: ${err.message}`));
    }
  }

  onResponse(handler: ResponseHandler): void {
    this.handler = handler;
  }

  async connect(): Promise<void> {
    await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
    await this.subscriber.subscribe(RESPONSE_CHANNEL, (raw) => void this.receive(raw));
    console.log(`[pipeline] Connected to Redis at ${REDIS_URL}`);
    console.log(`[pipeline] Publishing to '${REQUEST_CHANNEL}', listening on '${RESPONSE_CHANNEL}'`);
  }

  /**
   * Publish a request. Throws PipelineUnavailableError if no worker is
   * subscribed: the message would otherwise be dropped silently.
   */
  async send(request: PipelineRequest): Promise<void> {
    const payload = JSON.stringify(request);
    const receivers = await this.publisher.publish(REQUEST_CHANNEL, payload);
    console.log(`[pipeline] -> ${request.type} ${request.request_id} (${receivers} worker(s)): ${truncate(payload)}`);
    if (receivers === 0) throw new PipelineUnavailableError();
  }

  private async receive(raw: string): Promise<void> {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      console.warn(`[pipeline] <- ignoring non-JSON message: ${truncate(raw)}`);
      return;
    }
    const response = asPipelineResponse(data);
    if (!response) {
      console.warn(`[pipeline] <- ignoring unknown message: ${truncate(raw)}`);
      return;
    }
    try {
      await this.handler(response);
    } catch (err) {
      console.error(`[pipeline] Error handling ${response.type} ${response.request_id}:`, err);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.subscriber.quit(), this.publisher.quit()]);
  }
}

export const pipeline = new PipelineClient();
