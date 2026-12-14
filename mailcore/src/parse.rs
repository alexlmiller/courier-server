// SPDX-License-Identifier: AGPL-3.0-only
use mail_parser::{AddressList, MessageParser, MessagePart, PartKind, TextList};
use serde::Serialize;

#[derive(Serialize, Debug, PartialEq)]
pub struct EmailAddress {
	pub name: Option<String>,
	pub email: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Part {
	pub part_id: u32,
	pub parent_id: Option<u32>,
	pub r#type: String,
	pub charset: Option<String>,
	pub disposition: Option<String>,
	pub name: Option<String>,
	pub cid: Option<String>,
	pub language: Option<Vec<String>>,
	pub location: Option<String>,
	/// Decoded size in bytes.
	pub size: usize,
	pub header_start: u32,
	pub body_start: u32,
	pub end: u32,
	pub is_multipart: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ParsedEmail {
	pub message_id: Option<Vec<String>>,
	pub in_reply_to: Option<Vec<String>>,
	pub references: Option<Vec<String>>,
	pub subject: Option<String>,
	/// Subject with reply and forward prefixes removed, lowercased, for threading.
	pub thread_name: Option<String>,
	pub from: Option<Vec<EmailAddress>>,
	pub to: Option<Vec<EmailAddress>>,
	pub cc: Option<Vec<EmailAddress>>,
	pub bcc: Option<Vec<EmailAddress>>,
	pub reply_to: Option<Vec<EmailAddress>>,
	pub sender: Option<Vec<EmailAddress>>,
	/// Unix seconds from the Date header.
	pub sent_at: Option<i64>,
	pub size: usize,
	pub preview: String,
	pub has_attachment: bool,
	pub text_body: Vec<u32>,
	pub html_body: Vec<u32>,
	pub attachments: Vec<u32>,
	pub parts: Vec<Part>,
	/// Plain text for the search index, capped at `max_text` bytes.
	pub search_text: String,
	/// Top-level header names and raw values, in order, at most `MAX_HEADERS`.
	pub headers: Vec<(String, String)>,
	/// Top-level From fields in the whole header block, `headers` cap or not.
	pub from_count: u32,
	/// Mailboxes in the From field, whatever `fit` or `MAX_LIST` kept of `from`.
	pub from_addresses: u32,
	/// True when `headers` doesn't hold every top-level field whole: more than `MAX_HEADERS`, a
	/// value or name cut to `MAX_HEADER_VALUE` or `MAX_TOKEN`, or fields past `MAX_PARSED_BYTES`.
	/// The first field of each `ESSENTIAL` name is kept wherever it is in the block.
	pub headers_truncated: bool,
	/// True when the `max_parsed` budget cut an address or id list, `parts` or `headers`. A parse
	/// without the budget (or the raw message) holds the rest.
	pub truncated: bool,
	/// True when sending can rebuild the message without losing anything (src/account/outbound.ts
	/// builds it from the first text/plain of `text_body`, the first text/html of `html_body` and
	/// `attachments`): every body part is one of those, and no cap (`MAX_PARTS`, `MAX_LIST`,
	/// `MAX_SUBJECT`) cut the parts, an address or id list or the subject. Also false for a
	/// signed or encrypted structure (rebuilding breaks it), a text/plain and a text/html body
	/// that aren't alternatives of one multipart/alternative (sending makes them alternatives),
	/// a Content-Location in a multipart/related or on an HTML body part or a part enclosing it
	/// (sending drops it, and with it the base of relative links), and more than one Reply-To
	/// address (Email Service carries one). Independent of the budget.
	pub rebuildable: bool,
	/// `PARSE_VERSION` of the mailcore that made the parse. Parses stored without it may hold a
	/// clipped header value with `headers_truncated` false.
	pub parse_version: u32,
}

/// Version of the stored parse format: 2 marks clipped header values in `headers_truncated` and
/// has `from_addresses`; 3 refuses a located multipart/related in `rebuildable`; 4 refuses a
/// Content-Location base of an HTML body. Sending trusts `rebuildable` only from a parse of the
/// current version.
pub const PARSE_VERSION: u32 = 4;

/// Addresses kept per address field, and ids per Message-ID list field.
pub const MAX_LIST: usize = 1000;
/// Bytes kept of a display name, message id, part name, Content-ID or Content-Location.
pub const MAX_NAME: usize = 1024;
/// Bytes kept of an address (RFC 5321 allows 254).
pub const MAX_EMAIL: usize = 512;
/// Bytes kept of a media type, charset, disposition, language tag or header field name.
pub const MAX_TOKEN: usize = 256;
/// Content-Language tags kept per part.
pub const MAX_LANGUAGES: usize = 16;
/// Most bytes the stored parse may take, `search_text` aside: it is stored in one SQLite row with
/// the email. Lists are cut to fit as `fit` gives, and `truncated` is set.
pub const MAX_PARSED_BYTES: usize = 256 * 1024;

/// Header fields kept ahead of the others (`fit`), in this order: the first field of each name.
/// Spam, triage and sender checks read them from the stored parse.
const ESSENTIAL: &[&str] = &[
	"authentication-results",
	"from",
	"sender",
	"reply-to",
	"subject",
	"date",
	"message-id",
	"precedence",
	"auto-submitted",
	"x-github-reason",
];
/// Distinct `List-*` field names kept as essential (RFC 2369, RFC 2919, RFC 8058).
const MAX_LIST_FIELDS: usize = 16;

/// `s` cut to at most `max` bytes on a character boundary, owned.
fn capped(s: &str, max: usize) -> String {
	truncate(s, max).to_string()
}

/// The list's addresses, at most `MAX_LIST`. Sets `capped` when it had more.
fn addrs(list: Option<AddressList<'_>>, capped_out: &mut bool) -> Option<Vec<EmailAddress>> {
	let list = list?;
	if list.mailboxes().nth(MAX_LIST).is_some() {
		*capped_out = true;
	}
	let out: Vec<EmailAddress> = list
		.mailboxes()
		.take(MAX_LIST)
		.filter_map(|m| {
			Some(EmailAddress {
				name: m.name().map(|n| capped(n, MAX_NAME)),
				email: capped(m.address()?, MAX_EMAIL),
			})
		})
		.collect();
	if out.is_empty() { None } else { Some(out) }
}

fn ids(list: Option<TextList<'_>>, capped_out: &mut bool) -> Option<Vec<String>> {
	let list = list?;
	if list.len() > MAX_LIST {
		*capped_out = true;
	}
	let out: Vec<String> =
		(0..list.len().min(MAX_LIST)).filter_map(|i| list.get(i)).map(|s| capped(s, MAX_NAME)).collect();
	if out.is_empty() { None } else { Some(out) }
}

fn truncate(s: &str, max: usize) -> &str {
	if s.len() <= max {
		return s;
	}
	let mut end = max;
	while !s.is_char_boundary(end) {
		end -= 1;
	}
	&s[..end]
}

fn part_type(p: &MessagePart<'_>) -> String {
	let t = match p.content_type() {
		Some(ct) => match ct.subtype() {
			Some(sub) => format!("{}/{}", ct.ctype(), sub).to_ascii_lowercase(),
			None => ct.ctype().to_ascii_lowercase(),
		},
		None => match p.kind() {
			PartKind::Multipart => "multipart/mixed".into(),
			_ => "text/plain".into(),
		},
	};
	capped(&t, MAX_TOKEN)
}

/// Parts listed per message. Later parts stay in the raw message but aren't indexed.
pub const MAX_PARTS: usize = 1000;
/// Top-level header fields kept, and the bytes kept of each value.
pub const MAX_HEADERS: usize = 500;
/// Longest stored subject, in bytes. Regex rules and the thread key run over it.
pub const MAX_SUBJECT: usize = 2048;
pub const MAX_HEADER_VALUE: usize = 16 * 1024;

fn type_is(msg: &mail_parser::Message<'_>, id: u32, t: &str) -> bool {
	msg.part(id).is_some_and(|p| part_type(&p) == t)
}

/// Parses `raw`. `max_text` caps `search_text`; `max_parsed` is the budget `fit` holds the rest
/// to (0: no budget).
pub fn parse_message(raw: &[u8], max_text: usize, max_parsed: usize) -> Option<ParsedEmail> {
	parse_with(raw, max_text, max_parsed, false)
}

/// The parse sending reads: every part and address up to the caps, no budget, no search text,
/// and of the header fields only the `ESSENTIAL` ones (so `headers_truncated` is true whenever
/// the message has any other field).
pub fn parse_outbound(raw: &[u8]) -> Option<ParsedEmail> {
	parse_with(raw, 0, 0, true)
}

/// The nearest multipart both parts are in, by part id.
fn common_ancestor(msg: &mail_parser::Message<'_>, a: u32, b: u32) -> Option<u32> {
	let chain = |id: u32| {
		let mut out = Vec::new();
		let mut p = msg.part(id).and_then(|p| p.parent());
		while let Some(q) = p {
			out.push(q.id());
			p = q.parent();
		}
		out
	};
	let up_b = chain(b);
	chain(a).into_iter().find(|id| up_b.contains(id))
}

fn parse_with(raw: &[u8], max_text: usize, max_parsed: usize, essential_only: bool) -> Option<ParsedEmail> {
	let msg = MessageParser::default().parse(raw)?;
	let root = msg.root();

	let mut parts = Vec::new();
	let mut parts_capped = false;
	for (i, p) in root.parts().enumerate() {
		if i == MAX_PARTS {
			parts_capped = true;
			break;
		}
		let ct = p.content_type();
		let disposition = p.content_disposition().map(|d| capped(&d.ctype().to_ascii_lowercase(), MAX_TOKEN));
		parts.push(Part {
			part_id: p.id(),
			parent_id: p.parent().map(|q| q.id()),
			r#type: part_type(&p),
			charset: ct.as_ref().and_then(|c| c.attribute("charset")).map(|c| capped(c, MAX_TOKEN)),
			disposition,
			name: p.attachment_name().map(|n| capped(n, MAX_NAME)),
			cid: p.content_id().map(|c| capped(c.trim_matches(['<', '>']), MAX_NAME)),
			language: p.content_language().map(|l| {
				(0..l.len().min(MAX_LANGUAGES)).filter_map(|i| l.get(i)).map(|t| capped(t, MAX_TOKEN)).collect()
			}).filter(|l: &Vec<String>| !l.is_empty()),
			location: p.content_location().map(|l| capped(l, MAX_NAME)),
			size: if p.is_multipart() { 0 } else { p.decoded_len() },
			header_start: p.offset_header(),
			body_start: p.offset_body(),
			end: p.offset_end(),
			is_multipart: p.is_multipart(),
		});
	}

	let mut search_text = String::new();
	for body in root.text_bodies().take(MAX_PARTS) {
		if search_text.len() >= max_text {
			break;
		}
		if !search_text.is_empty() {
			search_text.push('\n');
		}
		search_text.push_str(truncate(&body, max_text - search_text.len().min(max_text)));
	}
	let search_text = truncate(&search_text, max_text).to_string();

	let all_headers: Vec<_> = root.headers().iter().collect();
	let from_count = all_headers.iter().filter(|h| matches!(h.name(), mail_parser::HeaderName::From)).count() as u32;
	// The first field of each essential name, wherever it is, and the first MAX_HEADERS fields.
	let mut first: Vec<Option<usize>> = vec![None; ESSENTIAL.len()];
	let mut lists: Vec<(String, usize)> = Vec::new();
	for (i, h) in all_headers.iter().enumerate() {
		let name = h.name().as_str().to_ascii_lowercase();
		if let Some(k) = ESSENTIAL.iter().position(|e| *e == name) {
			first[k].get_or_insert(i);
		} else if name.starts_with("list-") && name.len() <= MAX_TOKEN && !lists.iter().any(|(n, _)| *n == name) {
			if lists.len() < MAX_LIST_FIELDS {
				lists.push((name, i));
			}
		}
	}
	let essential: Vec<usize> = first.into_iter().flatten().chain(lists.into_iter().map(|(_, i)| i)).collect();
	let leading = if essential_only { 0 } else { all_headers.len().min(MAX_HEADERS) };
	let mut indexes: Vec<usize> = (0..leading).chain(essential.iter().copied()).collect();
	indexes.sort_unstable();
	indexes.dedup();
	let mut clipped = false;
	let headers: Vec<(String, String)> = indexes
		.iter()
		.map(|&i| {
			let h = all_headers[i];
			let name = h.name().to_string();
			let value = String::from_utf8_lossy(h.raw_value());
			let value = value.trim();
			clipped |= name.len() > MAX_TOKEN || value.len() > MAX_HEADER_VALUE;
			(capped(&name, MAX_TOKEN), truncate(value, MAX_HEADER_VALUE).to_string())
		})
		.collect();
	let headers_truncated = indexes.len() < all_headers.len() || clipped;
	// Positions in `headers` of the essential fields, in ESSENTIAL order.
	let essential: Vec<usize> = essential.iter().filter_map(|i| indexes.binary_search(i).ok()).collect();

	// What sending rebuilds (outbound.ts): the first text/plain and text/html body, and the
	// attachments. Any other body part would be lost.
	let text_ids: Vec<u32> = root.text_body().map(|p| p.id()).collect();
	let html_ids: Vec<u32> = root.html_body().map(|p| p.id()).collect();
	let attachment_ids: Vec<u32> = root.attachments().map(|p| p.id()).collect();
	let text = text_ids.iter().copied().find(|&id| type_is(&msg, id, "text/plain"));
	let html = html_ids.iter().copied().find(|&id| type_is(&msg, id, "text/html"));
	let lost = text_ids
		.iter()
		.chain(&html_ids)
		.any(|id| Some(*id) != text && Some(*id) != html && !attachment_ids.contains(id));
	// Sending rebuilds a text and an HTML body as multipart/alternative: they must be that already.
	let interleaved = match (text, html) {
		(Some(t), Some(h)) if t != h => {
			common_ancestor(&msg, t, h).is_none_or(|id| !type_is(&msg, id, "multipart/alternative"))
		}
		_ => false,
	};
	// Rebuilding a signed or encrypted structure (RFC 1847) breaks the signature or the data.
	// An S/MIME message whose whole body is the enveloped or signed data counts too.
	let protected = root.parts().any(|p| {
		let t = part_type(&p);
		t == "multipart/signed"
			|| t == "multipart/encrypted"
			|| (p.parent().is_none() && (t == "application/pkcs7-mime" || t == "application/x-pkcs7-mime"))
	});
	// Sending carries a part's Content-ID but not its Content-Location: HTML in a
	// multipart/related that refers to a part (or a base) by location would lose it (RFC 2557).
	let located = root.parts().any(|p| {
		if p.content_location().is_none() {
			return false;
		}
		let mut q = Some(p);
		while let Some(x) = q {
			if part_type(&x) == "multipart/related" {
				return true;
			}
			q = x.parent();
		}
		false
	});
	// A Content-Location on an HTML body part or a part enclosing it is the base URI of the
	// HTML's relative links (RFC 2557 section 4.4), which sending would drop.
	let based = html_ids.iter().filter(|&&id| type_is(&msg, id, "text/html")).any(|&id| {
		let mut q = msg.part(id);
		while let Some(x) = q {
			if x.content_location().is_some() {
				return true;
			}
			q = x.parent();
		}
		false
	});
	let mut list_capped = false;
	let from_addresses = root.from().map_or(0, |l| l.mailboxes().count()) as u32;
	let from = addrs(root.from(), &mut list_capped);
	let to = addrs(root.to(), &mut list_capped);
	let cc = addrs(root.cc(), &mut list_capped);
	let bcc = addrs(root.bcc(), &mut list_capped);
	let reply_to = addrs(root.reply_to(), &mut list_capped);
	let sender = addrs(root.sender(), &mut list_capped);
	let subject_capped = root.subject().is_some_and(|s| s.len() > MAX_SUBJECT);
	let reply_many = reply_to.as_ref().is_some_and(|l| l.len() > 1);
	let in_reply_to = ids(root.in_reply_to(), &mut list_capped);
	let references = ids(root.references(), &mut list_capped);

	// Part ids number the parts of nested messages too, so the ids listed here have gaps.
	let kept: std::collections::HashSet<u32> = parts.iter().map(|p| p.part_id).collect();
	let listed = |id: &u32| kept.contains(id);

	let mut parsed = ParsedEmail {
		message_id: root.message_id().map(|id| vec![capped(id, MAX_NAME)]),
		in_reply_to,
		references,
		subject: root.subject().map(|s| truncate(s, MAX_SUBJECT).to_string()),
		thread_name: root.thread_name().map(|s| truncate(s.trim(), MAX_SUBJECT).to_lowercase()),
		from,
		to,
		cc,
		bcc,
		reply_to,
		sender,
		sent_at: root.date().filter(|d| d.is_valid()).map(|d| d.to_timestamp()),
		size: raw.len(),
		preview: root.body_preview(256).map(|p| p.into_owned()).unwrap_or_default(),
		has_attachment: root.has_attachments(),
		text_body: text_ids.into_iter().filter(listed).collect(),
		html_body: html_ids.into_iter().filter(listed).collect(),
		attachments: attachment_ids.into_iter().filter(listed).collect(),
		parts,
		search_text,
		headers,
		from_count,
		from_addresses,
		headers_truncated,
		truncated: false,
		rebuildable: !(parts_capped || list_capped || subject_capped || lost || interleaved || protected || located || based || reply_many),
		parse_version: PARSE_VERSION,
	};
	if max_parsed > 0 {
		fit(&mut parsed, &essential, max_parsed);
	}
	Some(parsed)
}

/// Counts the bytes written to it.
struct Counter(usize);

impl std::io::Write for Counter {
	fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
		self.0 += b.len();
		Ok(b.len())
	}

	fn flush(&mut self) -> std::io::Result<()> {
		Ok(())
	}
}

/// Serialized size of one list entry, with its separator. Counts without allocating the JSON.
fn json_len<T: Serialize>(v: &T) -> usize {
	let mut c = Counter(0);
	serde_json::to_writer(&mut c, v).map_or(usize::MAX, |()| c.0 + 1)
}

/// One list `fit` cuts: entry sizes, the bytes it may take in the first pass, and the entries kept.
struct Slot {
	sizes: Vec<usize>,
	share: usize,
	kept: usize,
}

impl Slot {
	fn new<T: Serialize>(list: &[T], share: usize) -> Self {
		Slot { sizes: list.iter().map(json_len).collect(), share, kept: 0 }
	}

	/// Keeps entries while they fit in `budget` (and `left`), charging both.
	fn grow(&mut self, budget: usize, left: &mut usize) {
		let mut budget = budget.min(*left);
		while let Some(&size) = self.sizes.get(self.kept) {
			if size > budget {
				break;
			}
			budget -= size;
			*left -= size;
			self.kept += 1;
		}
	}

	fn cut(&self) -> bool {
		self.kept < self.sizes.len()
	}
}

/// Holds the parse, `search_text` aside, to `max` bytes. The scalar fields (subject, preview, the
/// body part ids) are kept. Each list then gets up to its share, in order: the essential header
/// fields, the sender's addresses, the message ids threading reads, the parts, References, the
/// recipients. What is left goes to the lists in the same order, then to the other header fields.
/// So no list can starve the ones after it. Each list keeps a prefix.
fn fit(p: &mut ParsedEmail, essential: &[usize], max: usize) {
	let text = std::mem::take(&mut p.search_text);
	if json_len(&*p) <= max {
		p.search_text = text;
		return;
	}
	let take_addr = |v: &mut Option<Vec<EmailAddress>>| v.take().unwrap_or_default();
	let take_ids = |v: &mut Option<Vec<String>>| v.take().unwrap_or_default();
	let mut from = take_addr(&mut p.from);
	let mut sender = take_addr(&mut p.sender);
	let mut reply_to = take_addr(&mut p.reply_to);
	let mut message_id = take_ids(&mut p.message_id);
	let mut in_reply_to = take_ids(&mut p.in_reply_to);
	let mut references = take_ids(&mut p.references);
	let mut to = take_addr(&mut p.to);
	let mut cc = take_addr(&mut p.cc);
	let mut bcc = take_addr(&mut p.bcc);
	let mut parts = std::mem::take(&mut p.parts);
	let all_headers = std::mem::take(&mut p.headers);
	let is_essential: std::collections::HashSet<usize> = essential.iter().copied().collect();
	let essential_fields: Vec<&(String, String)> = essential.iter().map(|&i| &all_headers[i]).collect();
	let other_pos: Vec<usize> = (0..all_headers.len()).filter(|i| !is_essential.contains(i)).collect();
	let other_fields: Vec<&(String, String)> = other_pos.iter().map(|&i| &all_headers[i]).collect();
	const K: usize = 1024;
	let mut slots = [
		Slot::new(&essential_fields, 112 * K),
		Slot::new(&from, 16 * K),
		Slot::new(&sender, 4 * K),
		Slot::new(&reply_to, 8 * K),
		Slot::new(&message_id, 4 * K),
		Slot::new(&in_reply_to, 8 * K),
		Slot::new(&parts, 64 * K),
		Slot::new(&references, 16 * K),
		Slot::new(&to, 8 * K),
		Slot::new(&cc, 8 * K),
		Slot::new(&bcc, 4 * K),
		Slot::new(&other_fields, 0),
	];
	let mut left = max.saturating_sub(json_len(&*p));
	for s in slots.iter_mut() {
		let share = s.share;
		s.grow(share, &mut left);
	}
	for s in slots.iter_mut() {
		s.grow(usize::MAX, &mut left);
	}
	let cut = slots[..11].iter().any(Slot::cut);
	let headers_cut = slots[0].cut() || slots[11].cut();
	let mut keep_pos: Vec<usize> = essential[..slots[0].kept].to_vec();
	keep_pos.extend_from_slice(&other_pos[..slots[11].kept]);
	keep_pos.sort_unstable();
	let [s_from, s_sender, s_reply, s_mid, s_irt, s_parts, s_refs, s_to, s_cc, s_bcc] =
		std::array::from_fn(|i| slots[i + 1].kept);
	from.truncate(s_from);
	sender.truncate(s_sender);
	reply_to.truncate(s_reply);
	message_id.truncate(s_mid);
	in_reply_to.truncate(s_irt);
	parts.truncate(s_parts);
	references.truncate(s_refs);
	to.truncate(s_to);
	cc.truncate(s_cc);
	bcc.truncate(s_bcc);
	let some = |l: Vec<EmailAddress>| if l.is_empty() { None } else { Some(l) };
	let some_ids = |l: Vec<String>| if l.is_empty() { None } else { Some(l) };
	(p.from, p.sender, p.reply_to) = (some(from), some(sender), some(reply_to));
	(p.message_id, p.in_reply_to, p.references) = (some_ids(message_id), some_ids(in_reply_to), some_ids(references));
	(p.to, p.cc, p.bcc) = (some(to), some(cc), some(bcc));
	let kept: std::collections::HashSet<u32> = parts.iter().map(|x| x.part_id).collect();
	for ids in [&mut p.text_body, &mut p.html_body, &mut p.attachments] {
		ids.retain(|id| kept.contains(id));
	}
	p.parts = parts;
	let mut all_headers: Vec<Option<(String, String)>> = all_headers.into_iter().map(Some).collect();
	p.headers = keep_pos.iter().filter_map(|&i| all_headers[i].take()).collect();
	p.headers_truncated |= headers_cut;
	p.truncated = cut || headers_cut;
	p.search_text = text;
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BodyValue {
	pub value: String,
	pub is_truncated: bool,
	pub is_encoding_problem: bool,
}

pub fn body_value(raw: &[u8], part_id: u32, max_bytes: usize) -> Option<BodyValue> {
	let msg = MessageParser::default().parse(raw)?;
	let part = msg.part(part_id)?;
	let (text, problems) = part.text_checked()?;
	let full_len = text.len();
	let value = if max_bytes > 0 { truncate(&text, max_bytes).to_string() } else { text.into_owned() };
	Some(BodyValue {
		is_truncated: value.len() < full_len,
		value,
		is_encoding_problem: !problems.is_empty(),
	})
}

/// Decoded text of the message's HTML body parts (`text/html` only), in order, at most
/// `max_total` bytes across all of them. Parses the message once.
pub fn html_bodies(raw: &[u8], max_total: usize) -> Option<Vec<String>> {
	let msg = MessageParser::default().parse(raw)?;
	let mut left = max_total;
	let mut out = Vec::new();
	for part in msg.root().html_body().take(MAX_PARTS) {
		if left == 0 {
			break;
		}
		if !matches!(part.kind(), PartKind::Html) {
			continue;
		}
		let Some(text) = part.text() else { continue };
		let kept = truncate(&text, left);
		left -= kept.len();
		out.push(kept.to_string());
	}
	Some(out)
}

/// How many part ids after `part_id` name the parts of the message nested in it (a
/// `message/rfc822` or `message/global` part, at any depth), when parsing that message's own
/// bytes numbers the same parts: its part `k` is then part `part_id + 1 + k` here. None for any
/// other part, or when the numbering differs (a nesting depth one parse cuts and the other
/// doesn't).
pub fn nested_part_count(raw: &[u8], part_id: u32) -> Option<u32> {
	let msg = MessageParser::default().parse(raw)?;
	let part = msg.part(part_id)?;
	let nested = part.nested()?;
	if nested.root_part().id() != part_id + 1 {
		return None;
	}
	let inside = |p: &MessagePart<'_>| {
		let mut m = Some(p.message());
		while let Some(x) = m {
			if x.id() == nested.id() {
				return true;
			}
			m = x.container().map(|c| c.message());
		}
		false
	};
	let mut count = 0u32;
	while let Some(p) = part_id.checked_add(1 + count).and_then(|id| msg.part(id)) {
		if !inside(&p) {
			break;
		}
		count += 1;
	}
	let own = part.decoded();
	let own = MessageParser::default().parse(own.as_ref())?;
	(own.parts().len() == count as usize).then_some(count)
}

pub fn part_bytes(raw: &[u8], part_id: u32) -> Option<Vec<u8>> {
	let msg = MessageParser::default().parse(raw)?;
	let part = msg.part(part_id)?;
	if part.is_multipart() {
		return Some(part.raw_body().to_vec());
	}
	Some(part.decoded().into_owned())
}

#[cfg(test)]
mod tests {
	use super::*;

	const SIMPLE: &[u8] = b"From: Ann <ann@example.com>\r\nTo: bob@example.org, \"Cy\" <cy@example.org>\r\nSubject: Re: Lunch\r\nMessage-ID: <a1@example.com>\r\nIn-Reply-To: <a0@example.com>\r\nReferences: <z@example.com> <a0@example.com>\r\nDate: Sat, 05 Dec 2026 10:00:00 +0000\r\n\r\nSee you at noon.\r\n";

	#[test]
	fn caps_parts_and_headers() {
		let mut m = String::new();
		for i in 0..(MAX_HEADERS + 20) {
			m.push_str(&format!("X-H{i}: {}\r\n", "v".repeat(if i == 0 { MAX_HEADER_VALUE + 100 } else { 1 })));
		}
		m.push_str("Content-Type: multipart/mixed; boundary=b\r\n\r\n");
		for i in 0..(MAX_PARTS + 50) {
			m.push_str(&format!("--b\r\nContent-Type: text/plain\r\n\r\npart {i}\r\n"));
		}
		m.push_str("--b--\r\n");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert_eq!(p.parts.len(), MAX_PARTS);
		assert_eq!(p.headers.len(), MAX_HEADERS);
		assert!(p.headers[0].1.len() <= MAX_HEADER_VALUE);
		assert!(p.headers_truncated);
		let kept: Vec<u32> = p.parts.iter().map(|x| x.part_id).collect();
		assert!(p.text_body.iter().chain(&p.attachments).all(|id| kept.contains(id)));
	}

	#[test]
	fn parses_headers_and_body() {
		let p = parse_message(SIMPLE, 1024, MAX_PARSED_BYTES).unwrap();
		assert_eq!(p.message_id, Some(vec!["a1@example.com".into()]));
		assert_eq!(p.in_reply_to, Some(vec!["a0@example.com".into()]));
		assert_eq!(p.references.unwrap().len(), 2);
		assert_eq!(p.thread_name.as_deref(), Some("lunch"));
		assert_eq!(p.from.unwrap()[0].email, "ann@example.com");
		assert_eq!(p.to.unwrap().len(), 2);
		assert_eq!(p.sent_at, Some(1_796_464_800));
		assert!(p.search_text.starts_with("See you at noon"));
		assert_eq!(p.text_body.len(), 1);
		let v = body_value(SIMPLE, p.text_body[0], 3).unwrap();
		assert_eq!(v.value, "See");
		assert!(v.is_truncated);
	}

	#[test]
	fn attachment_offsets_and_bytes() {
		let raw = b"From: a@b.c\r\nSubject: x\r\nContent-Type: multipart/mixed; boundary=\"B\"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nhello\r\n--B\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"a.bin\"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC\r\n--B--\r\n";
		let p = parse_message(raw, 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.has_attachment);
		let att = p.parts.iter().find(|x| x.name.as_deref() == Some("a.bin")).unwrap();
		assert_eq!(att.r#type, "application/octet-stream");
		assert_eq!(att.size, 3);
		assert_eq!(part_bytes(raw, att.part_id).unwrap(), vec![0, 1, 2]);
	}

	#[test]
	fn html_bodies_share_one_cap() {
		let raw = b"From: a@b.c\r\nContent-Type: multipart/mixed; boundary=\"B\"\r\n\r\n--B\r\nContent-Type: text/html\r\n\r\n<p>one</p>\r\n--B\r\nContent-Type: text/plain\r\n\r\nplain\r\n--B\r\nContent-Type: text/html\r\n\r\n<p>two</p>\r\n--B--\r\n";
		let all = html_bodies(raw, 1 << 20).unwrap();
		assert_eq!(all.len(), 2, "{all:?}");
		assert!(all[1].contains("two"));
		let capped = html_bodies(raw, 5).unwrap();
		assert_eq!(capped.iter().map(String::len).sum::<usize>(), 5);
	}

	#[test]
	fn truncate_respects_char_boundaries() {
		assert_eq!(truncate("héllo", 2), "h");
	}
	#[test]
	fn counts_from_fields_past_the_header_cap() {
		// Review round 8: a second From after MAX_HEADERS fields was the one from() returned.
		let mut m = String::from("From: ann@example.com\r\n");
		for i in 0..MAX_HEADERS {
			m.push_str(&format!("X-H{i}: v\r\n"));
		}
		m.push_str("From: ceo@example.org\r\n\r\nx\r\n");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert_eq!(p.from_count, 2);
		assert!(p.headers_truncated);
		assert_eq!(p.headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case("from")).count(), 1);
		let one = parse_message(SIMPLE, 1024, MAX_PARSED_BYTES).unwrap();
		assert_eq!(one.from_count, 1);
		assert!(!one.headers_truncated);
	}

	#[test]
	fn keeps_parts_after_a_nested_message() {
		let raw = b"From: a@b.c\r\nSubject: x\r\nContent-Type: multipart/mixed; boundary=\"B\"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nhello\r\n--B\r\nContent-Type: message/rfc822\r\n\r\nFrom: c@d.e\r\nSubject: inner\r\nContent-Type: multipart/mixed; boundary=\"I\"\r\n\r\n--I\r\nContent-Type: text/plain\r\n\r\ninner one\r\n--I\r\nContent-Type: text/plain\r\n\r\ninner two\r\n--I--\r\n\r\n--B\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"late.pdf\"\r\n\r\n%PDF\r\n--B--\r\n";
		let p = parse_message(raw, 1024, MAX_PARSED_BYTES).unwrap();
		let late = p.parts.iter().find(|x| x.name.as_deref() == Some("late.pdf")).unwrap();
		assert!(late.part_id as usize >= p.parts.len(), "the fixture must have gapped ids");
		assert!(p.attachments.contains(&late.part_id), "{:?}", p.attachments);
		assert_eq!(p.attachments.len(), 2);
	}

	#[test]
	fn caps_address_lists() {
		let to: Vec<String> = (0..(MAX_LIST + 50)).map(|i| format!("u{i}@example.com")).collect();
		let refs: Vec<String> = (0..(MAX_LIST + 50)).map(|i| format!("<r{i}@example.com>")).collect();
		let m = format!("From: a@example.com\r\nTo: {}\r\nReferences: {}\r\n\r\nx\r\n", to.join(", "), refs.join(" "));
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert_eq!(p.to.unwrap().len(), MAX_LIST);
		assert_eq!(p.references.unwrap().len(), MAX_LIST);
	}

	#[test]
	fn caps_strings() {
		let long = "x".repeat(10_000);
		let m = format!(
			"From: \"{long}\" <{long}@example.com>\r\nMessage-ID: <{long}@example.com>\r\nReferences: <{long}@a>\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/{long}; charset=\"é{long}\"\r\nContent-Disposition: attachment; filename=\"{long}\"\r\nContent-ID: <{long}>\r\nContent-Location: {long}\r\n\r\nx\r\n--b--\r\n"
		);
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		let from = &p.from.unwrap()[0];
		assert!(from.name.as_ref().unwrap().len() <= MAX_NAME);
		assert!(from.email.len() <= MAX_EMAIL);
		assert!(p.message_id.unwrap()[0].len() <= MAX_NAME);
		assert!(p.references.unwrap()[0].len() <= MAX_NAME);
		let part = p.parts.iter().find(|x| !x.is_multipart).unwrap();
		assert!(part.r#type.len() <= MAX_TOKEN);
		assert!(part.charset.as_ref().unwrap().len() <= MAX_TOKEN);
		for s in [&part.name, &part.cid, &part.location] {
			assert!(s.as_ref().unwrap().len() <= MAX_NAME);
		}
	}

	// Review round 10 (agy P1-2).
	#[test]
	fn caps_header_names_and_languages() {
		let langs: Vec<String> = (0..100).map(|i| format!("x-{}{i}", "l".repeat(500))).collect();
		let m = format!(
			"X-{}: 1\r\nFrom: a@example.com\r\nContent-Type: text/plain\r\nContent-Language: {}\r\n\r\nx\r\n",
			"a".repeat(200_000),
			langs.join(", ")
		);
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.headers[0].0.len() <= MAX_TOKEN);
		let lang = p.parts[0].language.as_ref().unwrap();
		assert_eq!(lang.len(), MAX_LANGUAGES);
		assert!(lang.iter().all(|l| l.len() <= MAX_TOKEN));
		assert!(!p.truncated);
	}

	// Review round 10 (Codex P1-12): 500 headers of 16 KiB alone are 8 MB in one SQLite row.
	#[test]
	fn bounds_the_serialized_parse() {
		let mut m = String::from("From: a@example.com\r\nTo: b@example.com\r\nMessage-ID: <m@example.com>\r\n");
		for i in 0..MAX_HEADERS {
			m.push_str(&format!("X-H{i}: {}\r\n", "v".repeat(MAX_HEADER_VALUE)));
		}
		let cc: Vec<String> = (0..MAX_LIST).map(|i| format!("\"{}\" <u{i}@example.com>", "n".repeat(900))).collect();
		m.push_str(&format!("Cc: {}\r\n\r\nbody\r\n", cc.join(", ")));
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		let size = serde_json::to_vec(&ParsedEmail { search_text: String::new(), ..p }).unwrap().len();
		assert!(size <= MAX_PARSED_BYTES, "{size}");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.truncated && p.headers_truncated);
		// The sender and ids come first, then the recipients, parts and headers.
		assert_eq!(p.from.unwrap()[0].email, "a@example.com");
		assert_eq!(p.message_id, Some(vec!["m@example.com".into()]));
		assert_eq!(p.to.unwrap().len(), 1);
		assert!(p.cc.unwrap().len() < MAX_LIST);
		assert!(p.search_text.starts_with("body"));
		let small = parse_message(SIMPLE, 1024, MAX_PARSED_BYTES).unwrap();
		assert!(!small.truncated && !small.headers_truncated);
	}

	// Review round 11 (agy P1-1): padding lists ahead of the essential fields and the parts.
	#[test]
	fn padding_never_starves_essential_fields_or_parts() {
		let mut m = String::new();
		for i in 0..600 {
			m.push_str(&format!("X-Pad{i}: {}\r\n", "p".repeat(400)));
		}
		m.push_str("Authentication-Results: mx.cloudflare.net; dmarc=fail header.from=paypal.com policy.dmarc=reject\r\n");
		m.push_str("From: \"PayPal\" <service@paypal.com>\r\nList-Id: <x.example>\r\nSubject: hi\r\n");
		let cc: Vec<String> = (0..MAX_LIST).map(|i| format!("\"{}\" <u{i}@example.com>", "n".repeat(200))).collect();
		let refs: Vec<String> = (0..MAX_LIST).map(|i| format!("<{}{i}@example.com>", "r".repeat(200))).collect();
		m.push_str(&format!("Cc: {}\r\nReferences: {}\r\n", cc.join(", "), refs.join(" ")));
		m.push_str("Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n");
		for i in 0..20 {
			m.push_str(&format!("--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"f{i}.pdf\"\r\n\r\n%PDF\r\n"));
		}
		m.push_str("--b--\r\n");
		assert!(m.len() > 290_000);
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.truncated && p.headers_truncated);
		let names: Vec<String> = p.headers.iter().map(|(n, _)| n.to_ascii_lowercase()).collect();
		for n in ["authentication-results", "from", "list-id", "subject"] {
			assert!(names.contains(&n.to_string()), "{n} missing");
		}
		// In message order: the kept padding comes before the fields after it.
		let ar = names.iter().position(|n| n == "authentication-results").unwrap();
		assert!(names[..ar].iter().all(|n| n.starts_with("x-pad")));
		assert_eq!(p.parts.len(), 22);
		assert_eq!(p.attachments.len(), 20);
		assert!(p.text_body.len() == 1);
		let size = serde_json::to_vec(&ParsedEmail { search_text: String::new(), ..p }).unwrap().len();
		assert!(size <= MAX_PARSED_BYTES, "{size}");
	}

	// Review round 11 (Codex P2): a clipped value is a truncated header list; From is counted apart.
	#[test]
	fn clipped_values_mark_the_headers_truncated() {
		let folded = format!("X-Long: {}\r\n", vec!["w".repeat(70); 300].join("\r\n "));
		let m = format!("From: a@example.com\r\n{folded}\r\nx\r\n");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.headers_truncated);
		assert!(!p.truncated);
		assert_eq!(p.from_count, 1);
		let mut m = String::from("From: a@example.com\r\n");
		for i in 0..505 {
			m.push_str(&format!("X-H{i}: v\r\n"));
		}
		m.push_str("\r\nx\r\n");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.headers_truncated);
		assert_eq!(p.from_count, 1);
		assert!(p.rebuildable);
	}

	// Review round 11 (Codex P1-1): every part without the budget, and what sending can't rebuild.
	#[test]
	fn rebuildable_and_the_unbudgeted_parse() {
		let mut m = String::from("From: a@example.com\r\nTo: b@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n");
		for i in 0..400 {
			m.push_str(&format!("--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"{}{i}.bin\"\r\n\r\nx\r\n", "a".repeat(800)));
		}
		m.push_str("--b--\r\n");
		let stored = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(stored.truncated && stored.attachments.len() < 400);
		assert!(stored.rebuildable);
		let full = parse_message(m.as_bytes(), 0, 0).unwrap();
		assert!(!full.truncated);
		assert_eq!(full.attachments.len(), 400);
		// A second text part between attachments is a body part sending would drop.
		let mixed = b"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\none\r\n--b\r\nContent-Type: image/png\r\nContent-Disposition: inline\r\n\r\nPNG\r\n--b\r\nContent-Type: text/plain\r\n\r\ntwo\r\n--b--\r\n";
		assert!(!parse_message(mixed, 0, 0).unwrap().rebuildable);
		assert!(parse_message(SIMPLE, 0, 0).unwrap().rebuildable);
		let mut many = String::from("From: a@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n");
		for _ in 0..MAX_PARTS {
			many.push_str("--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment\r\n\r\nx\r\n");
		}
		many.push_str("--b--\r\n");
		assert!(!parse_message(many.as_bytes(), 0, 0).unwrap().rebuildable);
	}

	// Review round 12 (Codex P1-3, agy P2-8): structures sending can't rebuild whole.
	#[test]
	fn rebuildable_refuses_what_sending_would_change() {
		let signed = b"From: a@example.com\r\nContent-Type: multipart/signed; protocol=\"application/pgp-signature\"; boundary=s\r\n\r\n--s\r\nContent-Type: text/plain\r\n\r\nhi\r\n--s\r\nContent-Type: application/pgp-signature\r\n\r\nSIG\r\n--s--\r\n";
		assert!(!parse_message(signed, 0, 0).unwrap().rebuildable);
		let encrypted = b"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\"; boundary=e\r\n\r\n--e\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n--e\r\nContent-Type: application/octet-stream\r\n\r\nDATA\r\n--e--\r\n--m--\r\n";
		assert!(!parse_message(encrypted, 0, 0).unwrap().rebuildable);
		let smime = b"From: a@example.com\r\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC\r\n";
		assert!(!parse_message(smime, 0, 0).unwrap().rebuildable);
		// A forwarded signed message is an attachment, sent whole.
		let forwarded = format!(
			"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=f\r\n\r\n--f\r\nContent-Type: text/plain\r\n\r\nfyi\r\n--f\r\nContent-Type: message/rfc822\r\n\r\n{}\r\n--f--\r\n",
			std::str::from_utf8(signed).unwrap()
		);
		assert!(parse_message(forwarded.as_bytes(), 0, 0).unwrap().rebuildable);
		// Plain then HTML in sequence under mixed: both are shown, not alternatives.
		let sequential = b"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\none\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>two</p>\r\n--b--\r\n";
		assert!(!parse_message(sequential, 0, 0).unwrap().rebuildable);
		let alternative = b"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nhi\r\n--a\r\nContent-Type: multipart/related; boundary=r\r\n\r\n--r\r\nContent-Type: text/html\r\n\r\n<img src=\"cid:i@x\">\r\n--r\r\nContent-Type: image/png\r\nContent-ID: <i@x>\r\n\r\nPNG\r\n--r--\r\n--a--\r\n--m\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\n\r\n%PDF\r\n--m--\r\n";
		assert!(parse_message(alternative, 0, 0).unwrap().rebuildable);
		let replies = b"From: a@example.com\r\nReply-To: b@example.com, c@example.com\r\n\r\nhi\r\n";
		assert!(!parse_message(replies, 0, 0).unwrap().rebuildable);
		let refs: Vec<String> = (0..(MAX_LIST + 1)).map(|i| format!("<r{i}@example.com>")).collect();
		let long = format!("From: a@example.com\r\nReferences: {}\r\n\r\nhi\r\n", refs.join(" "));
		assert!(!parse_message(long.as_bytes(), 0, 0).unwrap().rebuildable);
	}

	// Review round 13 (Codex P2): a multipart/related part found by Content-Location.
	#[test]
	fn rebuildable_refuses_a_located_related_part() {
		let located = b"From: a@example.com\r\nContent-Type: multipart/related; boundary=r\r\n\r\n--r\r\nContent-Type: text/html\r\n\r\n<img src=\"logo.png\">\r\n--r\r\nContent-Type: image/png\r\nContent-Location: logo.png\r\n\r\nPNG\r\n--r--\r\n";
		assert!(!parse_message(located, 0, 0).unwrap().rebuildable);
		// A located attachment outside multipart/related loses nothing a reader resolves.
		let attached = b"From: a@example.com\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nhi\r\n--m\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\nContent-Location: a.pdf\r\n\r\n%PDF\r\n--m--\r\n";
		assert!(parse_message(attached, 0, 0).unwrap().rebuildable);
	}

	// Review round 14 (Codex P2): a Content-Location enclosing the HTML body is its base URI.
	#[test]
	fn rebuildable_refuses_a_located_html_base() {
		let root = b"From: a@example.com\r\nContent-Location: https://example.com/dir/\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nhi\r\n--a\r\nContent-Type: text/html\r\n\r\n<a href=\"page.html\">p</a>\r\n--a--\r\n";
		let p = parse_message(root, 0, 0).unwrap();
		assert!(!p.rebuildable);
		assert_eq!(p.parse_version, 4);
		let own = b"From: a@example.com\r\nContent-Type: text/html\r\nContent-Location: https://example.com/dir/x.html\r\n\r\n<a href=\"page.html\">p</a>\r\n";
		assert!(!parse_message(own, 0, 0).unwrap().rebuildable);
		// A located text body has no links to resolve.
		let text = b"From: a@example.com\r\nContent-Location: https://example.com/dir/\r\n\r\nhi\r\n";
		assert!(parse_message(text, 0, 0).unwrap().rebuildable);
	}

	// Review round 14 (Codex P2): parts of a message nested at any depth.
	#[test]
	fn nested_part_count_at_any_depth() {
		let inner = "From: b@example.com\r\nContent-Type: multipart/alternative; boundary=i\r\n\r\n--i\r\nContent-Type: text/plain\r\n\r\ntwo\r\n--i\r\nContent-Type: text/html\r\n\r\n<p>two</p>\r\n--i--\r\n";
		let middle = format!("From: m@example.com\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\none\r\n--m\r\nContent-Type: message/rfc822\r\n\r\n{inner}\r\n--m--\r\n");
		let outer = format!("From: o@example.com\r\nContent-Type: multipart/mixed; boundary=o\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee\r\n--o\r\nContent-Type: message/rfc822\r\n\r\n{middle}\r\n--o\r\nContent-Type: text/plain\r\n\r\nsibling\r\n--o--\r\n");
		let raw = outer.as_bytes();
		// 0 mixed, 1 text, 2 message, 3.. middle: 3 mixed, 4 text, 5 message, 6.. inner: 6
		// alternative, 7 text, 8 html; then 9 the sibling.
		assert_eq!(nested_part_count(raw, 2), Some(6));
		assert_eq!(nested_part_count(raw, 5), Some(3));
		assert_eq!(nested_part_count(raw, 1), None);
		assert_eq!(nested_part_count(raw, 9), None);
		let two = part_bytes(raw, 8).unwrap();
		assert_eq!(std::str::from_utf8(&two).unwrap().trim(), "<p>two</p>");
		let octet = outer.replace("Content-Type: message/rfc822", "Content-Type: application/octet-stream");
		assert_eq!(nested_part_count(octet.as_bytes(), 2), None);
	}

	// Review round 12 (agy P2-7): the From address count survives `fit`.
	#[test]
	fn from_addresses_is_counted_before_fit() {
		// Every share full, and From over its own: the third address is cut.
		let name = "n".repeat(MAX_NAME);
		let from: Vec<String> = (0..40).map(|i| format!("\"{name}\" <f{i}@example.com>")).collect();
		let mut m = format!("From: {}\r\n", from.join(", "));
		for i in 0..16 {
			m.push_str(&format!("List-X{i}: {}\r\n", "v".repeat(MAX_HEADER_VALUE)));
		}
		let many = |p: &str| (0..100).map(|i| format!("\"{}\" <{p}{i}@example.com>", "n".repeat(500))).collect::<Vec<_>>().join(", ");
		let refs: Vec<String> = (0..200).map(|i| format!("<{}{i}@example.com>", "r".repeat(200))).collect();
		m.push_str(&format!("To: {}\r\nCc: {}\r\nBcc: {}\r\nReferences: {}\r\n", many("t"), many("c"), many("b"), refs.join(" ")));
		m.push_str("Content-Type: multipart/mixed; boundary=b\r\n\r\n");
		for i in 0..200 {
			m.push_str(&format!("--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"{}{i}\"\r\n\r\nx\r\n", "a".repeat(500)));
		}
		m.push_str("--b--\r\n");
		let p = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(p.truncated);
		assert!(p.from.as_ref().unwrap().len() < 40, "the fixture must cut From");
		assert_eq!(p.from_count, 1);
		assert_eq!(p.from_addresses, 40);
		assert_eq!(p.parse_version, PARSE_VERSION);
	}

	// Review round 12 (agy P2-4): sizes are counted, not serialized; sending's parse keeps every
	// part and recipient and only the essential header fields.
	#[test]
	fn outbound_parse_and_json_len() {
		let v: Vec<String> = (0..100).map(|i| format!("\"{i}\u{2}")).collect();
		assert_eq!(json_len(&v), serde_json::to_vec(&v).unwrap().len() + 1);
		let mut m = String::from("From: a@example.com\r\nSubject: s\r\n");
		for i in 0..MAX_HEADERS {
			m.push_str(&format!("X-H{i}: {}\r\n", "v".repeat(4096)));
		}
		let to: Vec<String> = (0..30).map(|i| format!("\"{}\" <t{i}@example.com>", "n".repeat(900))).collect();
		let bcc: Vec<String> = (0..15).map(|i| format!("\"{}\" <b{i}@example.com>", "n".repeat(900))).collect();
		m.push_str(&format!("To: {}\r\nBcc: {}\r\n", to.join(", "), bcc.join(", ")));
		m.push_str("Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n");
		for i in 0..450 {
			m.push_str(&format!("--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"{}{i}.bin\"\r\n\r\nx\r\n", "a".repeat(600)));
		}
		m.push_str("--b--\r\n");
		let stored = parse_message(m.as_bytes(), 1024, MAX_PARSED_BYTES).unwrap();
		assert!(stored.truncated);
		let p = parse_outbound(m.as_bytes()).unwrap();
		assert!(!p.truncated && p.headers_truncated && p.rebuildable);
		assert_eq!(p.to.unwrap().len(), 30);
		assert_eq!(p.bcc.unwrap().len(), 15);
		assert_eq!(p.attachments.len(), 450);
		let names: Vec<&str> = p.headers.iter().map(|(n, _)| n.as_str()).collect();
		assert!(names.contains(&"From") && names.contains(&"Subject"), "{names:?}");
		assert!(!names.iter().any(|n| n.starts_with("X-H")));
	}
}
