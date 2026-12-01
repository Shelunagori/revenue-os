import { PgBoss } from 'pg-boss';

export interface EnqueueOptions {
  /** Deduplicates while a job with the same key is queued or active. */
  singletonKey?: string;
  startAfterSec?: number;
}

/**
 * Queue port. Business code depends on this, never on pg-boss directly, so the
 * backend can move to Redis/BullMQ without touching callers (ADR-0005).
 */
export interface Queue {
  start(): Promise<void>;
  stop(): Promise<void>;
  enqueue(name: string, data: Record<string, unknown>, opts?: EnqueueOptions): Promise<void>;
  /** Handler throws -> job is retried with exponential backoff. */
  work(name: string, handler: (data: Record<string, unknown>) => Promise<void>): Promise<void>;
  schedule(name: string, cron: string): Promise<void>;
}

export const QUEUES = {
  ingestProcess: 'ingest.process',
  ingestSweep: 'ingest.sweep',
} as const;

const QUEUE_DEFAULTS = {
  retryLimit: 5,
  retryDelay: 5,
  retryBackoff: true,
  retryDelayMax: 600,
  expireInSeconds: 120,
};

/**
 * pg-boss on Postgres, as queue_user (owns only the pgboss schema).
 * Must use a DIRECT (non-PgBouncer) connection: LISTEN/NOTIFY + advisory locks.
 */
export class PgBossQueue implements Queue {
  private readonly boss: PgBoss;
  private started: Promise<void> | null = null;
  private stopped = false;
  private readonly created = new Set<string>();

  constructor(
    connectionString: string,
    private readonly workOpts: {
      pollingIntervalSeconds?: number;
      batchSize?: number;
      concurrency?: number;
    } = {},
  ) {
    this.boss = new PgBoss({
      connectionString,
      schema: 'pgboss',
      createSchema: false,
      max: 3,
      application_name: 'revenue-os-queue',
    });
    this.boss.on('error', (err) => console.error('pg-boss error', err.message));
  }

  start(): Promise<void> {
    this.started ??= this.boss.start().then(() => undefined);
    return this.started;
  }

  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    await this.boss.stop({ graceful: true, timeout: 5000 });
  }

  private async ensure(name: string): Promise<void> {
    await this.start();
    if (this.created.has(name)) return;
    if (!(await this.boss.getQueue(name))) await this.boss.createQueue(name, QUEUE_DEFAULTS);
    this.created.add(name);
  }

  async enqueue(
    name: string,
    data: Record<string, unknown>,
    opts: EnqueueOptions = {},
  ): Promise<void> {
    await this.ensure(name);
    await this.boss.send(name, data, {
      ...(opts.singletonKey ? { singletonKey: opts.singletonKey } : {}),
      ...(opts.startAfterSec ? { startAfter: opts.startAfterSec } : {}),
    });
  }

  /**
   * Batched, concurrent worker: fetch up to `batchSize` jobs per poll, run them in
   * parallel, report each job's own outcome (a failure retries only that job).
   * The previous default (1 job per 2 s poll) capped ingestion at ~0.5 events/s (k6 finding).
   */
  async work(
    name: string,
    handler: (data: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    await this.ensure(name);
    await this.boss.work<Record<string, unknown>>(
      name,
      {
        batchSize: this.workOpts.batchSize ?? 25,
        localConcurrency: this.workOpts.concurrency ?? 4,
        pollingIntervalSeconds: this.workOpts.pollingIntervalSeconds ?? 0.5,
        perJobResults: true,
      },
      async (jobs) => {
        const results = await Promise.allSettled(jobs.map((job) => handler(job.data)));
        return jobs.map((job, i) => ({
          id: job.id,
          status: results[i]!.status === 'fulfilled' ? ('completed' as const) : ('failed' as const),
        }));
      },
    );
  }

  async schedule(name: string, cron: string): Promise<void> {
    await this.ensure(name);
    await this.boss.schedule(name, cron);
  }
}

/** Used when no queue DB is configured: jobs are dropped and the sweeper can't run. */
export class DisabledQueue implements Queue {
  async start() {}
  async stop() {}
  async enqueue() {}
  async work() {}
  async schedule() {}
}
