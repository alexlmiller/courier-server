// SPDX-License-Identifier: AGPL-3.0-only
import { plainText } from "./body.js";
import type { Client } from "./client.js";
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
	notify: (text: string, action?: string, run?: () => void) => void;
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

export function compose({
	client,
	canSend,
	identities,
	mailboxes,
	mode,
	email,
	notify,
	refresh,
}: Options) {
	if (active) {
		active.querySelector("textarea")?.focus();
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
	const rich = mode === "draft" && email?.htmlBody?.some((part) => part.type === "text/html");
	if (
		rich &&
		!confirm(
			"Webmail edits drafts as plain text. Saving or sending will remove formatting. Continue?",
		)
	)
		return;
	const view = document.createElement("dialog");
	view.className = "composer";
	view.setAttribute("aria-label", title[mode]);
	// This template is static. Mail content only enters text nodes and form values.
	view.innerHTML = `
	<fieldset>
		<header><strong></strong><span role="status"></span>
			<button id="keep" title="Save and close (Esc)" aria-label="Save and close"></button>
		</header>
		<div class="fields">
			<div class="recipients">
				<label>To<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="to"></label>
				<button id="add-cc">Cc</button><button id="add-bcc">Bcc</button>
			</div>
			<label hidden>Cc<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="cc"></label>
			<label hidden>Bcc<input autocomplete="off" autocapitalize="none" inputmode="email" spellcheck="false" id="bcc"></label>
			<label>Subject<input id="subject" autocomplete="off"></label>
			<label>From<select></select></label>
		</div>
		<textarea aria-label="Message" placeholder="Write a message…"></textarea>
		<button id="quote" title="Show quoted message" aria-label="Show quoted message" hidden>•••</button>
		<div class="files"></div>
		<label class="later" hidden>Send at<input type="datetime-local" id="when"></label>
		<div role="alert"></div>
		<footer>
			<button id="send" title="Send (⌘ Enter)">Send <kbd>⌘↩</kbd></button>
			<button id="schedule" title="Schedule send" aria-label="Schedule send" aria-pressed="false"></button>
			<button id="save" title="Save draft (⌘ S)">Save draft</button>
			<input id="files" type="file" multiple hidden>
			<button id="attach" title="Attach files" aria-label="Attach files"></button>
			<button id="discard" title="Discard draft" aria-label="Discard draft"></button>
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
	const from = get<HTMLSelectElement>("select");
	const subject = get<HTMLInputElement>("#subject");
	const body = get<HTMLTextAreaElement>("textarea");
	const input = get<HTMLInputElement>("#files");
	const when = get<HTMLInputElement>("#when");
	const error = get('[role="alert"]');
	const status = get('[role="status"]');
	get("strong").textContent = canSend ? title[mode] : "Draft only";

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
	for (const identity of identities) from.add(new Option(identity.email, identity.id));
	from.value = initial.identity?.id ?? "";
	subject.value = initial.subject;
	body.value = initial.text;
	body.setSelectionRange(0, 0);
	let quote = initial.quote;
	get("#quote").hidden = !quote;
	get("#quote").onclick = () => {
		body.value += quote;
		quote = "";
		get("#quote").hidden = true;
		body.focus();
	};
	let scheduled = false;
	get("#schedule").onclick = () => {
		scheduled = !scheduled;
		get(".later").hidden = !scheduled;
		get("#schedule").setAttribute("aria-pressed", String(scheduled));
		get("#send").textContent = scheduled ? "Schedule" : "Send";
		if (scheduled) when.focus();
	};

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
	const read = (): Draft => {
		const identity = identities.find((i) => i.id === from.value);
		if (!identity) throw new Error("Pick a sending address.");
		return {
			identity,
			to: recipients(to.value),
			cc: recipients(cc.value),
			bcc: recipients(bcc.value),
			subject: subject.value,
			text: body.value + quote,
			attachments: [...files],
			inReplyTo: initial.inReplyTo,
			references: initial.references,
		};
	};
	// Only one save at a time. An in-flight save owns its snapshot, never the text
	// being typed. The next revision takes over the new id and attachment references.
	const save = async (forSend = false) => {
		while (writing) await writing;
		// Rebuild a rich draft before submission so only the visible plain text goes out.
		if (!dirty() && id && !(forSend && rich && id === email?.id)) return;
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
		if (e.target !== input && e.target !== when) changed();
	};
	const drawFiles = () => {
		const list = get(".files");
		list.replaceChildren();
		for (const file of files) {
			const button = document.createElement("button");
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
			if (view.open) body.focus();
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
	get("#save").onclick = close;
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
			if (!body.value.trim() && !files.length && !confirm("Send without any new text?")) return;
			await save(true);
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
			finish();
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
					: "Queued for sending",
				"Undo",
				undo,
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
				void close();
			}
		}
	};
	window.addEventListener("beforeunload", guard);
	document.body.append(view);
	active = view;
	view.show();
	(to.value ? body : to).focus();
}
