// SPDX-License-Identifier: AGPL-3.0-only
// SMTP submission (RFC 6409) to a relay such as smtp.gmail.com, for send-as addresses routed by
// Setting `server.smtpRoutes`. Implicit TLS on 465, STARTTLS (RFC 3207) on 587,
// AUTH PLAIN (RFC 4616). One message per connection.
import { base64 } from "../util/ids";

/** A relay: where mail from one send-as address is submitted. Read from its SMTP_* secret. */
export interface SmtpRoute {
	host: string;
	port: 465 | 587;
	username: string;
}

/** The parts of a Workers `Socket` this client uses (cloudflare:sockets). */
export interface SmtpSocket {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	close(): Promise<void>;
	startTls(): SmtpSocket;
}

export type SmtpConnect = (
	host: string,
	port: number,
	secureTransport: "on" | "starttls",
) => SmtpSocket;

/**
 * A send that failed. `definite` is true when the relay can't have accepted the message (it said
 * no, or the connection ended before the final dot); false when the outcome is unknown.
 */
export class SmtpError extends Error {
	constructor(
		message: string,
		readonly definite: boolean,
		/** The relay's reply that refused the message, when there was one. */
		readonly reply: SmtpReply | null = null,
	) {
		super(message);
	}
}

/** A relay reply: the basic code and the enhanced status code (RFC 3463), when given. */
export interface SmtpReply {
	code: number;
	/** `class.subject.detail`, e.g. `4.5.3`, or null. */
	enhanced: string | null;
	/** The command it answered: `greeting`, `EHLO`, `STARTTLS`, `AUTH`, `MAIL FROM`, `RCPT TO`, `DATA` or `message` (after the final dot). */
	phase?: string;
}

/** Where a sender quota or rate refusal can come: once the relay knows the sender. */
const QUOTA_PHASES = new Set(["MAIL FROM", "RCPT TO", "DATA", "message"]);

/**
 * A refusal that says the sender is over a sending quota or rate, from the reply codes and the
 * SMTP phase alone (the text is the relay's and may quote an address). Transient (4xx): 421, a
 * 452 or enhanced x.4.5 (RFC 3463 "mail system congestion", RFC 5321 section 4.5.3.1.10 for 452
 * at RCPT TO). Permanent (5xx): only enhanced 5.4.5 once the sender is known (Gmail's daily
 * sending quota). Any other 5xx, such as 5.5.3 (too many recipients), refuses the message for
 * good. The enhanced code counts only when its class matches the reply's.
 */
export function isQuotaReply(r: SmtpReply): boolean {
	const cls = Math.floor(r.code / 100);
	const enhanced = r.enhanced?.startsWith(`${cls}.`) ? r.enhanced : null;
	const phase = r.phase === undefined || QUOTA_PHASES.has(r.phase);
	if (cls === 4) return r.code === 421 || ((r.code === 452 || enhanced === "4.4.5") && phase);
	if (cls === 5) return enhanced === "5.4.5" && phase;
	return false;
}

function replyOf(r: Reply, phase: string): SmtpReply {
	return {
		code: r.code,
		enhanced: /^([245]\.\d{1,3}\.\d{1,3})(?:\s|$)/.exec(r.text)?.[1] ?? null,
		phase,
	};
}

/** The whole exchange must finish inside the send lease (outbound.ts SEND_LEASE_MS). */
export const SMTP_DEADLINE_MS = 90_000;
/** How long QUIT may take once the message is accepted. */
const QUIT_MS = 5_000;

interface Reply {
	code: number;
	text: string;
}

/**
 * One deadline over the whole exchange. When it passes, every pending read or write rejects and
 * the current socket is closed.
 */
class Deadline {
	readonly expired: Promise<never>;
	private timer: ReturnType<typeof setTimeout>;
	socket: SmtpSocket | null = null;

	constructor(ms: number) {
		let fire!: (e: Error) => void;
		this.expired = new Promise<never>((_r, reject) => {
			fire = reject;
		});
		// Nobody may be waiting when it fires.
		this.expired.catch(() => undefined);
		this.timer = setTimeout(() => {
			fire(new Error("timed out"));
			this.socket?.close().catch(() => undefined);
		}, ms);
	}

	race<T>(p: Promise<T>): Promise<T> {
		return Promise.race([p, this.expired]);
	}

	clear(): void {
		clearTimeout(this.timer);
	}
}

class Conn {
	private reader: ReadableStreamDefaultReader<Uint8Array>;
	private writer: WritableStreamDefaultWriter<Uint8Array>;
	private buf = "";
	private decoder = new TextDecoder();

	constructor(
		public socket: SmtpSocket,
		private deadline: Deadline,
	) {
		deadline.socket = socket;
		this.reader = socket.readable.getReader();
		this.writer = socket.writable.getWriter();
	}

	private async line(): Promise<string> {
		for (;;) {
			const i = this.buf.indexOf("\r\n");
			if (i >= 0) {
				const l = this.buf.slice(0, i);
				this.buf = this.buf.slice(i + 2);
				return l;
			}
			if (this.buf.length > 64 * 1024) throw new Error("reply line too long");
			const { value, done } = await this.deadline.race(this.reader.read());
			if (done) throw new Error("connection closed");
			this.buf += this.decoder.decode(value, { stream: true });
		}
	}

	/** One reply, joining continuation lines (`250-...`). */
	async reply(): Promise<Reply> {
		const lines: string[] = [];
		for (;;) {
			const l = await this.line();
			const m = /^(\d{3})([ -])(.*)$/.exec(l) ?? /^(\d{3})()$/.exec(l);
			if (!m) throw new Error(`bad reply line ${JSON.stringify(l.slice(0, 80))}`);
			lines.push(m[3] ?? "");
			if (m[2] !== "-") return { code: Number(m[1]), text: lines.join(" ").trim() };
			if (lines.length > 200) throw new Error("reply too long");
		}
	}

	async write(data: string | Uint8Array): Promise<void> {
		await this.deadline.race(
			this.writer.write(typeof data === "string" ? new TextEncoder().encode(data) : data),
		);
	}

	async command(cmd: string): Promise<Reply> {
		await this.write(`${cmd}\r\n`);
		return this.reply();
	}

	release(): void {
		this.reader.releaseLock();
		this.writer.releaseLock();
	}
}

const CR = 0x0d;
const LF = 0x0a;
const DOT = 0x2e;

/**
 * Normalizes line ends to CRLF, escapes a leading dot on every line and ends with CRLF.CRLF
 * (RFC 5321 section 4.5.2). A bare LF and a bare CR are each a line end (RFC 5321 section
 * 2.3.8). Works on bytes, so 8-bit content passes unchanged. Two passes: the first sizes the
 * output, the second fills one exactly sized array.
 */
export function dotStuff(mime: Uint8Array): Uint8Array {
	let size = 0;
	let lineStart = true;
	for (let i = 0; i < mime.length; i++) {
		const b = mime[i] as number;
		if (lineStart && b === DOT) size++;
		if (b === LF) {
			if (mime[i - 1] !== CR) size++;
			lineStart = true;
		} else if (b === CR && mime[i + 1] !== LF) {
			size++;
			lineStart = true;
		} else lineStart = false;
		size++;
	}
	if (!lineStart) size += 2;
	size += 3;
	const out = new Uint8Array(size);
	let o = 0;
	lineStart = true;
	for (let i = 0; i < mime.length; i++) {
		const b = mime[i] as number;
		if (lineStart && b === DOT) out[o++] = DOT;
		if (b === LF) {
			if (mime[i - 1] !== CR) out[o++] = CR;
			out[o++] = LF;
			lineStart = true;
		} else if (b === CR && mime[i + 1] !== LF) {
			out[o++] = CR;
			out[o++] = LF;
			lineStart = true;
		} else {
			out[o++] = b;
			lineStart = false;
		}
	}
	if (!lineStart) {
		out[o++] = CR;
		out[o++] = LF;
	}
	out[o++] = DOT;
	out[o++] = CR;
	out[o] = LF;
	return out;
}

/** A path for MAIL FROM / RCPT TO: no brackets, spaces or controls. */
function path(addr: string): string {
	if (!/^[^\s<>\p{Cc}]+@[^\s<>\p{Cc}]+$/u.test(addr))
		throw new SmtpError(`rejected: bad address`, true);
	return `<${addr}>`;
}

function expect(r: Reply, ok: number, what: string): void {
	if (r.code !== ok)
		throw new SmtpError(
			`rejected by relay at ${what}: ${r.code} ${r.text}`,
			true,
			replyOf(r, what),
		);
}

/**
 * Submits `mime` through `route`. Resolves when the relay accepted the message; throws SmtpError
 * otherwise. Any failure before the final dot is sent is definite. The whole exchange shares one
 * deadline; a final 250 stands even if QUIT then stalls.
 */
export async function smtpSend(
	connect: SmtpConnect,
	route: SmtpRoute,
	password: string,
	mailFrom: string,
	rcptTo: string[],
	mime: Uint8Array,
	ehloName: string,
	deadlineMs = SMTP_DEADLINE_MS,
): Promise<void> {
	const deadline = new Deadline(deadlineMs);
	let conn: Conn | null = null;
	let dataSent = false;
	try {
		const from = path(mailFrom);
		const rcpts = rcptTo.map(path);
		const data = dotStuff(mime);
		conn = new Conn(
			connect(route.host, route.port, route.port === 465 ? "on" : "starttls"),
			deadline,
		);
		expect(await conn.reply(), 220, "greeting");
		let ehlo = await conn.command(`EHLO ${ehloName}`);
		expect(ehlo, 250, "EHLO");
		if (route.port === 587) {
			if (!/\bSTARTTLS\b/i.test(ehlo.text))
				throw new SmtpError("rejected: relay doesn't offer STARTTLS", true);
			expect(await conn.command("STARTTLS"), 220, "STARTTLS");
			conn.release();
			conn = new Conn(conn.socket.startTls(), deadline);
			ehlo = await conn.command(`EHLO ${ehloName}`);
			expect(ehlo, 250, "EHLO");
		}
		const plain = base64(new TextEncoder().encode(`\0${route.username}\0${password}`));
		expect(await conn.command(`AUTH PLAIN ${plain}`), 235, "AUTH");
		expect(await conn.command(`MAIL FROM:${from}`), 250, "MAIL FROM");
		for (const r of rcpts) {
			const reply = await conn.command(`RCPT TO:${r}`);
			if (reply.code !== 250 && reply.code !== 251)
				throw new SmtpError(
					`rejected by relay at RCPT TO ${r}: ${reply.code} ${reply.text}`,
					true,
					replyOf(reply, "RCPT TO"),
				);
		}
		expect(await conn.command("DATA"), 354, "DATA");
		dataSent = true;
		await conn.write(data);
		const final = await conn.reply();
		if (final.code !== 250)
			throw new SmtpError(
				`rejected by relay after DATA: ${final.code} ${final.text}`,
				true,
				replyOf(final, "message"),
			);
		// Accepted. QUIT is a courtesy: a stall or error there changes nothing.
		deadline.clear();
		const quit = new Deadline(Math.min(QUIT_MS, deadlineMs));
		const c = conn;
		await quit
			.race(c.command("QUIT"))
			.catch(() => undefined)
			.finally(() => quit.clear());
	} catch (e) {
		if (e instanceof SmtpError) throw e;
		const why = (e as Error).message || String(e);
		throw dataSent
			? new SmtpError(`unknown: no reply from relay after the message was sent (${why})`, false)
			: new SmtpError(
					`rejected: relay connection failed before the message was sent (${why})`,
					true,
				);
	} finally {
		deadline.clear();
		const close = new Deadline(Math.min(QUIT_MS, deadlineMs));
		await close
			.race(conn?.socket.close() ?? Promise.resolve())
			.catch(() => undefined)
			.finally(() => close.clear());
	}
}

/**
 * Verifies TLS/STARTTLS connectivity and AUTH PLAIN credentials against `route` without sending
 * mail ( admin connection test). Resolves on 235 Accepted; throws SmtpError otherwise.
 */
export async function smtpVerify(
	connect: SmtpConnect,
	route: SmtpRoute,
	password: string,
	ehloName: string,
	deadlineMs = 15_000,
): Promise<void> {
	const deadline = new Deadline(deadlineMs);
	let conn: Conn | null = null;
	try {
		conn = new Conn(
			connect(route.host, route.port, route.port === 465 ? "on" : "starttls"),
			deadline,
		);
		expect(await conn.reply(), 220, "greeting");
		let ehlo = await conn.command(`EHLO ${ehloName}`);
		expect(ehlo, 250, "EHLO");
		if (route.port === 587) {
			if (!/\bSTARTTLS\b/i.test(ehlo.text))
				throw new SmtpError("rejected: relay doesn't offer STARTTLS", true);
			expect(await conn.command("STARTTLS"), 220, "STARTTLS");
			conn.release();
			conn = new Conn(conn.socket.startTls(), deadline);
			ehlo = await conn.command(`EHLO ${ehloName}`);
			expect(ehlo, 250, "EHLO");
		}
		const plain = base64(new TextEncoder().encode(`\0${route.username}\0${password}`));
		expect(await conn.command(`AUTH PLAIN ${plain}`), 235, "AUTH");
		deadline.clear();
		const quit = new Deadline(Math.min(QUIT_MS, deadlineMs));
		const c = conn;
		await quit
			.race(c.command("QUIT"))
			.catch(() => undefined)
			.finally(() => quit.clear());
	} catch (e) {
		if (e instanceof SmtpError) throw e;
		const why = (e as Error).message || String(e);
		throw new SmtpError(`connection failed (${why})`, true);
	} finally {
		deadline.clear();
		const close = new Deadline(Math.min(QUIT_MS, deadlineMs));
		await close
			.race(conn?.socket.close() ?? Promise.resolve())
			.catch(() => undefined)
			.finally(() => close.clear());
	}
}
