// SPDX-License-Identifier: AGPL-3.0-only
import { htmlParts, plainText, sanitizeEditableHtml } from "./body.js";
import type { Client } from "./client.js";
import { remindIfNoReply } from "./mail.js";
import {
	addresses,
	cancelSend,
	type Draft,
	discard,
	type Mode,
	prepare,
	recipients,
	saveDraft,
	submit,
	UnknownSend,
} from "./send.js";
import type { Email, Identity, Mailbox } from "./types.js";
import { icon } from "./ui.js";

interface Options {
	client: Client;
	canSend: boolean;
	identities: Identity[];
	mailboxes: Mailbox[];
	mode: Mode;
	email?: Email | undefined;
	contacts?: string[] | undefined;
	onSendDone?: (() => Promise<void> | void) | undefined;
	notify: (text: string, action?: string, run?: () => void, countdownSeconds?: number) => void;
	refresh: () => void;
}

let active: HTMLDialogElement | null = null;

export function isComposing() {
	return active !== null;
}

const title = {
	new: "New message",
	reply: "Reply",
	all: "Reply all",
	forward: "Forward",
	draft: "Edit draft",
};
const message = (e: unknown) =>
	e instanceof Error ? e.message : "Something went wrong. Check your connection.";

function toLocalDatetimeValue(d: Date) {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(text: string) {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function textToHtml(text: string) {
	return escapeHtml(text).replaceAll("\n", "<br>");
}

function formatIdentity(i: Identity) {
	return i.name?.trim() ? `${i.name.trim()} <${i.email}>` : i.email;
}

function buildSignatureHtml(identity: Identity | undefined) {
	if (!identity) return "";
	if (identity.htmlSignature?.trim()) return sanitizeEditableHtml(identity.htmlSignature);
	if (identity.textSignature?.trim()) return textToHtml(identity.textSignature.trim());
	return "";
}

function hasRichFormatting(el: HTMLElement) {
	return !!el.querySelector("b,strong,i,em,u,s,a,ul,ol,li,blockquote,code,pre");
}

function attachAutocomplete(input: HTMLInputElement, contacts: string[], onPick: () => void) {
	if (!contacts.length) return;
	const list = document.createElement("div");
	list.className = "suggest";
	list.hidden = true;
	input.parentElement?.append(list);
	let index = 0;
	let matches: string[] = [];

	const currentToken = () => {
		const pos = input.selectionStart ?? input.value.length;
		const before = input.value.slice(0, pos);
		const sep = Math.max(before.lastIndexOf(","), before.lastIndexOf(";"));
		return {
			start: sep + 1,
			end: pos,
			query: before
				.slice(sep + 1)
				.trim()
				.toLowerCase(),
		};
	};

	const close = () => {
		list.hidden = true;
		matches = [];
	};

	const apply = (value: string) => {
		const { start, end } = currentToken();
		const prefix = input.value.slice(0, start);
		const suffix = input.value.slice(end).replace(/^\s*,?\s*/, "");
		const sep = prefix.trim() ? " " : "";
		input.value = `${prefix}${sep}${value}, ${suffix}`;
		const caret = `${prefix}${sep}${value}, `.length;
		input.setSelectionRange(caret, caret);
		close();
		onPick();
		input.focus();
	};

	const render = () => {
		const { query } = currentToken();
		if (query.length < 1) {
			close();
			return;
		}
		const used = new Set(
			input.value
				.split(/[,;]/)
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean),
		);
		matches = contacts
			.filter((c) => c.toLowerCase().includes(query) && !used.has(c.toLowerCase()))
			.slice(0, 6);
		if (!matches.length) {
			close();
			return;
		}
		index = Math.min(index, matches.length - 1);
		list.replaceChildren(
			...matches.map((item, i) => {
				const btn = document.createElement("button");
				btn.type = "button";
				btn.className = i === index ? "active" : "";
				btn.textContent = item;
				btn.onmousedown = (e) => {
					e.preventDefault();
					apply(item);
				};
				return btn;
			}),
		);
		list.hidden = false;
	};

	input.addEventListener("input", render);
	input.addEventListener("blur", () => window.setTimeout(close, 120));
	input.addEventListener("keydown", (e) => {
		if (list.hidden || !matches.length) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			index = (index + 1) % matches.length;
			render();
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			index = (index - 1 + matches.length) % matches.length;
			render();
		} else if (e.key === "Enter" || e.key === "Tab") {
			e.preventDefault();
			const picked = matches[index];
			if (picked) apply(picked);
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
		}
	});
}

export function compose({
	client,
	canSend,
	identities,
	mailboxes,
	mode,
	email,
	contacts = [],
	onSendDone,
	notify,
	refresh,
}: Options) {
	if (active) {
		active.querySelector<HTMLElement>(".editor")?.focus();
		notify("Finish or save your open draft first.");
		return;
	}
	const drafts = mailboxes.find((m) => m.role === "drafts")?.id;
	const sent = mailboxes.find((m) => m.role === "sent")?.id;
	if (!drafts || !sent || !identities.length) {
		notify("Compose needs Drafts, Sent and a sending address.");
		return;
	}
	const incomplete =
		email &&
		(Object.values(email.bodyValues ?? {}).some((p) => p.isTruncated || p.isEncodingProblem) ||
			!email.bodyValues ||
			[...(email.textBody ?? []), ...(email.htmlBody ?? [])].some(
				(p) => p.type.startsWith("text/") && !email.bodyValues?.[p.partId],
			) ||
			(email.hasAttachment && !email.attachments?.length));
	if (incomplete && (mode === "draft" || mode === "forward")) {
		notify(
			"The message didn't load completely. Open the full message before editing or forwarding.",
		);
		return;
	}
	const draftHtml =
		mode === "draft" && email?.htmlBody?.some((part) => part.type === "text/html")
			? sanitizeEditableHtml(htmlParts(email))
			: "";
	const canSendDone = canSend && (mode === "reply" || mode === "all") && !!onSendDone;
	let sendAndDone = canSendDone;

	const view = document.createElement("dialog");
	view.className = "composer";
	view.setAttribute("aria-label", title[mode]);
	// This template is static. Mail content only enters text nodes, form values, or sanitized HTML.
	view.innerHTML = `
	<fieldset>
		<header><strong></strong><span role="status"></span>
			<button type="button" id="keep" title="Save and close (Esc)" aria-label="Save and close"></button>
		</header>
		<div class="fields">
			<div class="recipients">
				<label>To<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="to"></label>
				<button type="button" id="add-cc">Cc</button><button type="button" id="add-bcc">Bcc</button>
			</div>
			<label hidden>Cc<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="cc"></label>
			<label hidden>Bcc<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="bcc"></label>
			<label>Subject<input id="subject" autocomplete="off"></label>
			<label id="from-row">From<select></select></label>
			<p class="compose-hint" id="alias-hint" hidden></p>
		</div>
		<div class="format-bar" role="toolbar" aria-label="Formatting">
			<button type="button" data-cmd="bold" title="Bold (⌘B)" aria-label="Bold"><b>B</b></button>
			<button type="button" data-cmd="italic" title="Italic (⌘I)" aria-label="Italic"><i>I</i></button>
			<button type="button" data-cmd="link" title="Insert link" aria-label="Insert link">Link</button>
			<button type="button" data-cmd="list" title="Bulleted list" aria-label="Bulleted list">• List</button>
		</div>
		<div class="editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Message" data-placeholder="Write a message…"></div>
		<button type="button" id="quote" title="Show quoted message" aria-label="Show quoted message" hidden>•••</button>
		<div class="files"></div>
		<div class="later" hidden>
			<label>Send at<input type="datetime-local" id="when"></label>
			<div class="later-presets">
				<button type="button" id="preset-tomorrow">Tomorrow 8 AM</button>
				<button type="button" id="preset-monday">Monday 9 AM</button>
				<span class="tz-hint" id="tz-hint"></span>
			</div>
		</div>
		<div class="remind-row" id="remind-row" hidden>
			<label>Follow-up
				<select id="remind">
					<option value="">No reminder</option>
					<option value="2">Remind if no reply in 2 days</option>
					<option value="5">Remind if no reply in 5 days</option>
					<option value="7">Remind if no reply in 1 week</option>
				</select>
			</label>
		</div>
		<div role="alert"></div>
		<footer>
			<button type="button" id="send" title="Send (⌘ Enter)"><span class="send-label">Send</span> <kbd>⌘↩</kbd></button>
			<button type="button" id="send-mode" class="send-mode" hidden></button>
			<button type="button" id="schedule" title="Schedule send" aria-label="Schedule send" aria-pressed="false"></button>
			<button type="button" id="save" title="Save draft (⌘ S)">Save</button>
			<input id="files" type="file" multiple hidden>
			<button type="button" id="attach" title="Attach files" aria-label="Attach files"></button>
			<button type="button" id="discard" title="Discard draft" aria-label="Discard draft"></button>
		</footer>
	</fieldset>`;
	const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
		view.querySelector<T>(selector) as T;
	get("#keep").append(icon("close"));
	get("#schedule").append(icon("clock"));
	get("#schedule").hidden = !canSend;
	get("#send").hidden = !canSend;
	get("#attach").append(icon("clip"));
	get("#discard").append(icon("trash"));
	const fields = get<HTMLFieldSetElement>("fieldset");
	const to = get<HTMLInputElement>("#to");
	const cc = get<HTMLInputElement>("#cc");
	const bcc = get<HTMLInputElement>("#bcc");
	const from = get<HTMLSelectElement>("#from-row select");
	const fromRow = get("#from-row");
	const aliasHint = get("#alias-hint");
	const subject = get<HTMLInputElement>("#subject");
	const editor = get<HTMLDivElement>(".editor");
	const input = get<HTMLInputElement>("#files");
	const when = get<HTMLInputElement>("#when");
	const remindRow = get("#remind-row");
	const remindSel = get<HTMLSelectElement>("#remind");
	const sendLabel = get(".send-label");
	const sendModeBtn = get<HTMLButtonElement>("#send-mode");
	const error = get('[role="alert"]');
	const status = get('[role="status"]');
	get("strong").textContent = canSend ? title[mode] : "Draft only";
	get("#tz-hint").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;

	let initial: ReturnType<typeof prepare>;
	try {
		initial = prepare(
			mode,
			identities,
			sent,
			email,
			email ? plainText(email) + (incomplete ? "\n[…]" : "") : "",
		);
		to.value = addresses(initial.to);
		cc.value = addresses(initial.cc);
		bcc.value = addresses(initial.bcc);
	} catch (e) {
		notify(message(e));
		return;
	}
	for (const field of [cc, bcc]) {
		const button = get(`#add-${field.id}`);
		const show = () => {
			button.hidden = true;
			field.closest("label")?.removeAttribute("hidden");
		};
		if (field.value) show();
		button.onclick = () => {
			show();
			field.focus();
		};
	}
	if (!initial.identity) from.add(new Option("Pick a sending address", ""));
	for (const identity of identities) from.add(new Option(formatIdentity(identity), identity.id));
	from.value = initial.identity?.id ?? "";
	if (identities.length === 1 && initial.identity) fromRow.hidden = true;
	if (
		(mode === "reply" || mode === "all") &&
		identities.length > 1 &&
		initial.identity &&
		email?.from?.[0]
	) {
		const who = email.from[0].name?.trim() || email.from[0].email;
		aliasHint.textContent = `${who} wrote to ${initial.identity.email}`;
		aliasHint.hidden = false;
	}
	subject.value = initial.subject;

	let usedRich = !!draftHtml;
	if (draftHtml) {
		editor.innerHTML = draftHtml;
	} else {
		editor.innerHTML = initial.text ? textToHtml(initial.text) : "";
	}

	// Insert identity signature on new messages, replies, and forwards (not existing drafts).
	const applySignature = (identity: Identity | undefined) => {
		const prevSig = editor.querySelector('[data-courier-sig="1"]');
		const sigHtml = buildSignatureHtml(identity);
		if (prevSig) {
			if (sigHtml) {
				prevSig.innerHTML = `-- <br>${sigHtml}`;
			} else {
				prevSig.remove();
			}
			return;
		}
		if (!sigHtml) return;
		const wrap = document.createElement("div");
		wrap.dataset.courierSig = "1";
		wrap.innerHTML = `-- <br>${sigHtml}`;
		if (editor.childNodes.length) {
			editor.append(document.createElement("br"), document.createElement("br"), wrap);
		} else {
			editor.append(document.createElement("br"), document.createElement("br"), wrap);
		}
		if (identity?.htmlSignature?.trim()) usedRich = true;
	};
	if (mode !== "draft") applySignature(initial.identity);
	from.onchange = () => {
		const nextIdent = identities.find((i) => i.id === from.value);
		if (mode !== "draft") applySignature(nextIdent);
		changed();
	};

	let quote = initial.quote;
	get("#quote").hidden = !quote;
	get("#quote").onclick = () => {
		const block = document.createElement("blockquote");
		block.textContent = quote.trim();
		editor.append(document.createElement("br"), block);
		quote = "";
		get("#quote").hidden = true;
		changed();
		editor.focus();
	};

	const updateSendLabel = () => {
		if (scheduled) {
			sendLabel.textContent = "Schedule";
			sendModeBtn.hidden = true;
		} else if (canSendDone) {
			sendLabel.textContent = sendAndDone ? "Send & Done" : "Send";
			sendModeBtn.hidden = false;
			sendModeBtn.textContent = sendAndDone ? "Send only" : "Send & Done";
			sendModeBtn.title = sendAndDone
				? "Switch to Send without archiving"
				: "Switch to Send & Done";
		} else {
			sendLabel.textContent = "Send";
			sendModeBtn.hidden = true;
		}
	};
	sendModeBtn.onclick = () => {
		sendAndDone = !sendAndDone;
		updateSendLabel();
	};

	let scheduled = false;
	const syncMinTime = () => {
		when.min = toLocalDatetimeValue(new Date(Date.now() + 60_000));
	};
	get("#schedule").onclick = () => {
		scheduled = !scheduled;
		get(".later").hidden = !scheduled;
		get("#schedule").setAttribute("aria-pressed", String(scheduled));
		updateSendLabel();
		if (scheduled) {
			syncMinTime();
			when.focus();
		}
	};
	get("#preset-tomorrow").onclick = () => {
		const d = new Date();
		d.setDate(d.getDate() + 1);
		d.setHours(8, 0, 0, 0);
		syncMinTime();
		when.value = toLocalDatetimeValue(d);
	};
	get("#preset-monday").onclick = () => {
		const d = new Date();
		d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
		d.setHours(9, 0, 0, 0);
		syncMinTime();
		when.value = toLocalDatetimeValue(d);
	};
	if (client.has("snooze") && canSend && email?.threadId) {
		remindRow.hidden = false;
	}
	updateSendLabel();

	// Formatting toolbar
	for (const btn of view.querySelectorAll<HTMLButtonElement>(".format-bar button")) {
		btn.onmousedown = (e) => e.preventDefault();
		btn.onclick = () => {
			editor.focus();
			const cmd = btn.dataset.cmd;
			if (cmd === "bold") {
				document.execCommand("bold");
				usedRich = true;
			} else if (cmd === "italic") {
				document.execCommand("italic");
				usedRich = true;
			} else if (cmd === "list") {
				document.execCommand("insertUnorderedList");
				usedRich = true;
			} else if (cmd === "link") {
				const href = prompt("Link URL (https://…)");
				if (href && /^https?:\/\//i.test(href.trim())) {
					document.execCommand("createLink", false, href.trim());
					usedRich = true;
				}
			}
			changed();
		};
	}

	let id = mode === "draft" ? email?.id : undefined;
	const files = initial.attachments.map((a) => ({ ...a }));
	let revision = 0;
	let saved = 0;
	let timer: number | undefined;
	let writing: Promise<void> | undefined;
	const dirty = () => revision !== saved;
	const guard = (e: BeforeUnloadEvent) => {
		if (dirty() || fields.disabled) {
			e.preventDefault();
			e.returnValue = true;
		}
	};
	const finish = () => {
		window.clearTimeout(timer);
		window.removeEventListener("beforeunload", guard);
		active = null;
		view.close();
		view.remove();
	};
	const editorPlainText = () => (editor.innerText || "").replace(/\r\n/g, "\n").trimEnd();
	const read = (): Draft => {
		const identity = identities.find((i) => i.id === from.value);
		if (!identity) throw new Error("Pick a sending address.");
		const bodyText = editorPlainText();
		const text = bodyText + quote;
		const keepHtml = usedRich || hasRichFormatting(editor);
		let html: string | undefined;
		if (keepHtml) {
			const clean = sanitizeEditableHtml(editor.innerHTML);
			const quotedHtml = quote ? `<br><blockquote>${textToHtml(quote.trim())}</blockquote>` : "";
			html = `${clean}${quotedHtml}`;
		}
		return {
			identity,
			to: recipients(to.value),
			cc: recipients(cc.value),
			bcc: recipients(bcc.value),
			subject: subject.value,
			text,
			...(html ? { html } : {}),
			attachments: [...files],
			inReplyTo: initial.inReplyTo,
			references: initial.references,
		};
	};
	// Only one save at a time. An in-flight save owns its snapshot, never the text
	// being typed. The next revision takes over the new id and attachment references.
	const save = async () => {
		while (writing) await writing;
		if (!dirty() && id) return;
		const current = revision;
		const draft = read();
		status.textContent = "Saving…";
		writing = saveDraft(client, drafts, draft, id, (result) => {
			id = result.id;
			draft.attachments.forEach((file, i) => {
				Object.assign(file, result.files[i]);
			});
		})
			.then(() => {
				saved = current;
				status.textContent = dirty() ? "" : "Saved";
			})
			.finally(() => {
				writing = undefined;
			});
		await writing;
	};
	const failed = (e: unknown) => {
		status.textContent = "";
		error.textContent = message(e);
	};
	const changed = () => {
		revision++;
		status.textContent = "";
		error.textContent = "";
		window.clearTimeout(timer);
		timer = window.setTimeout(() => {
			if (!fields.disabled) void save().catch(failed);
		}, 5000);
	};
	fields.oninput = (e) => {
		if (e.target !== input && e.target !== when && e.target !== remindSel) changed();
	};
	attachAutocomplete(to, contacts, changed);
	attachAutocomplete(cc, contacts, changed);
	attachAutocomplete(bcc, contacts, changed);

	const drawFiles = () => {
		const list = get(".files");
		list.replaceChildren();
		for (const file of files) {
			const button = document.createElement("button");
			button.type = "button";
			const name = file.name || "Attachment";
			button.textContent = `${name} ×`;
			button.title = `Remove ${name}`;
			button.setAttribute("aria-label", button.title);
			button.onclick = () => {
				files.splice(files.indexOf(file), 1);
				drawFiles();
				changed();
			};
			list.append(button);
		}
	};
	drawFiles();

	const run = async (action: () => Promise<void>) => {
		if (fields.disabled) return;
		fields.disabled = true;
		error.textContent = "";
		window.clearTimeout(timer);
		try {
			await action();
		} catch (e) {
			if (e instanceof UnknownSend) {
				finish();
				window.alert(e.message);
				refresh();
			} else failed(e);
		} finally {
			fields.disabled = false;
			if (view.open) editor.focus();
		}
	};
	const attach = (selection: File[]) =>
		run(async () => {
			if (
				selection.length + files.length > 50 ||
				[...selection, ...files].reduce((total, f) => total + f.size, 0) > 25_000_000
			)
				throw new Error("Attach up to 50 files totaling 25 MB.");
			for (const file of selection) {
				status.textContent = "Uploading…";
				files.push({ ...(await client.upload(file)), name: file.name });
				drawFiles();
				changed();
			}
		});
	get("#attach").onclick = () => input.click();
	input.onchange = () => {
		void attach(Array.from(input.files ?? []));
		input.value = "";
	};
	view.ondragover = (e) => {
		if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
	};
	view.ondrop = (e) => {
		if (!e.dataTransfer?.files.length) return;
		e.preventDefault();
		void attach(Array.from(e.dataTransfer.files));
	};
	const saveInPlace = () =>
		run(async () => {
			if (!dirty() && id) {
				status.textContent = "Saved";
				return;
			}
			await save();
		});
	const close = () =>
		run(async () => {
			const keep = dirty() || !!id;
			if (dirty()) await save();
			finish();
			if (keep) {
				notify("Draft saved");
				refresh();
			}
		});
	get("#keep").onclick = close;
	get("#save").onclick = saveInPlace;
	get("#discard").onclick = () => {
		if ((id || dirty()) && !confirm("Discard this draft?")) return;
		void run(async () => {
			try {
				while (writing) await writing;
				if (id) await discard(client, id, drafts);
			} catch (e) {
				if (!confirm(`${message(e)} Close without saving these edits? A server copy may remain.`))
					return;
			}
			finish();
			if (id) refresh();
		});
	};

	const send = () =>
		run(async () => {
			const draft = read();
			if (!draft.to.length && !draft.cc.length && !draft.bcc.length)
				throw new Error("Add a recipient.");
			if (scheduled && !(when.value && Date.parse(when.value) > Date.now()))
				throw new Error("Choose a future date and time.");
			if (!editorPlainText().trim() && !files.length && !confirm("Send without any new text?"))
				return;
			await save();
			if (!id) throw new Error("Couldn't save draft.");
			status.textContent = "Submitting…";
			const result = await submit(
				client,
				id,
				drafts,
				sent,
				draft,
				scheduled ? new Date(when.value).toISOString() : undefined,
			);
			const remindDays = Number(remindSel.value);
			if (remindDays > 0 && email?.threadId && client.has("snooze")) {
				const until = new Date(Date.now() + remindDays * 86_400_000).toISOString();
				await remindIfNoReply(client, email.threadId, until).catch(() => {});
			}
			const shouldArchive = !scheduled && sendAndDone && !!onSendDone;
			finish();
			if (shouldArchive) {
				try {
					await onSendDone?.();
				} catch {}
			}
			const undo = async () => {
				try {
					await cancelSend(client, result.id, drafts);
					notify("Send canceled. See Drafts.");
				} catch (e) {
					notify(message(e));
				}
				refresh();
			};
			notify(
				scheduled
					? `Scheduled for ${new Date(result.sendAt).toLocaleString()}`
					: shouldArchive
						? "Sent & archived"
						: "Queued for sending",
				"Undo",
				undo,
				scheduled ? undefined : 10,
			);
			refresh();
		});
	get("#send").onclick = send;
	view.onkeydown = (e) => {
		if (e.isComposing) return;
		e.stopPropagation();
		if (e.key === "Escape") {
			e.preventDefault();
			void close();
		}
		if (e.metaKey || e.ctrlKey) {
			if (canSend && e.key === "Enter") {
				e.preventDefault();
				void send();
			}
			if (e.key.toLowerCase() === "s") {
				e.preventDefault();
				void saveInPlace();
			}
		}
	};
	window.addEventListener("beforeunload", guard);
	document.body.append(view);
	active = view;
	view.show();
	if (to.value) {
		editor.focus();
		const sel = window.getSelection();
		if (sel) {
			const range = document.createRange();
			range.setStart(editor, 0);
			range.collapse(true);
			sel.removeAllRanges();
			sel.addRange(range);
		}
	} else {
		to.focus();
	}
}
