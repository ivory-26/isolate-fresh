import { createHash } from "node:crypto";

/**
 * Fixed synthetic operational query for the Infer-a-thon public runbook demo.
 * Only this fixed query and allowlisted public excerpts ever leave the worker
 * for SIE Serverless scoring — never tenant goals, repo URLs, or secrets.
 */
export const FIXED_SYNTHETIC_RUNBOOK_QUERY_ID = "delayed-background-job-v1";
export const FIXED_SYNTHETIC_RUNBOOK_QUERY =
	"Background job queue is delayed with rising pending jobs, worker timeouts, and dead-lettered retries.";

export type RunbookCorpusEntry = {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly excerpt: string;
	readonly sha256: string;
};

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function entry(
	id: string,
	title: string,
	url: string,
	excerpt: string,
): RunbookCorpusEntry {
	return {
		id,
		title,
		url,
		excerpt,
		sha256: sha256Hex(excerpt),
	};
}

/**
 * Reviewed, bounded corpus of public operational runbook excerpts.
 *
 * Baseline order intentionally places general infrastructure runbooks (0-2)
 * ahead of background-job queue runbooks (3-5) so that semantic reranking for
 * the delayed-background-job query demonstrably changes the top-3 order while
 * fallback paths deterministically preserve baseline [0, 1, 2].
 */
export const PUBLIC_RUNBOOK_CORPUS: readonly RunbookCorpusEntry[] = [
	entry(
		"0",
		"PostgreSQL Connection Pool Saturation",
		"https://www.postgresql.org/docs/current/runtime-config-connection.html",
		"When max_connections is reached, new client handshakes fail or stall. Inspect pg_stat_activity for idle-in-transaction sessions, verify pooler limits, and avoid raising max_connections without tuning work_mem.",
	),
	entry(
		"1",
		"Kubernetes Pod CrashLoopBackOff Triage",
		"https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/",
		"Check kubectl describe pod and previous container logs (--previous) to distinguish OOMKilled exit code 137 from application startup failures or failing liveness probes.",
	),
	entry(
		"2",
		"Redis Memory Eviction and OOM",
		"https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/memory-optimization/",
		"Monitor used_memory against maxmemory and evicted_keys in INFO memory. Sudden eviction spikes indicate unbounded key growth or missing TTLs on cache entries.",
	),
	entry(
		"3",
		"BullMQ Stalled Jobs and Worker Lock Renewal",
		"https://docs.bullmq.io/guide/workers/stalled-jobs",
		"Delayed or stuck background queues occur when CPU-bound handlers block the event loop and miss lock renewals, causing jobs to be marked stalled, retried, and eventually moved to failed or dead-letter states.",
	),
	entry(
		"4",
		"Amazon SQS Visibility Timeout and Dead-Letter Queues",
		"https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html",
		"If a consumer takes longer than the queue visibility timeout, the message becomes visible again and is redelivered to another worker until maxReceiveCount sends it to the dead-letter queue.",
	),
	entry(
		"5",
		"Celery Task Retries, Backoff, and Queue Backlog",
		"https://docs.celeryq.dev/en/stable/userguide/tasks.html#retrying",
		"Rising pending task backlogs with worker timeouts often stem from unthrottled retries without exponential backoff and jitter, saturating worker concurrency and delaying newly enqueued jobs.",
	),
] as const;
