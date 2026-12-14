/**
 * Queue message produced by the email() handler. Everything else about the delivery
 * (envelope, source, R2 key, hash, size, Cloudflare's Authentication-Results) lives in the
 * receipt row that the AccountDO committed before this was enqueued.
 */
export interface IngestMessage {
	/** ULID minted per email() invocation; the raw message is stored at `raw/<receiptId>`. */
	receiptId: string;
	/** Account whose AccountDO holds the receipt. */
	accountId: string;
}
