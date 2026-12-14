// SPDX-License-Identifier: AGPL-3.0-only
use base64::Engine;
use mail_builder::{MessageBuilder, headers::address::Address, headers::raw::Raw};
use serde::Deserialize;

#[derive(Deserialize, Debug, Clone)]
pub struct Addr {
	pub name: Option<String>,
	pub email: String,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
	pub r#type: String,
	pub name: Option<String>,
	pub cid: Option<String>,
	#[serde(default)]
	pub inline: bool,
	/// Base64 content.
	pub data: String,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
	pub message_id: String,
	pub from: Vec<Addr>,
	#[serde(default)]
	pub to: Vec<Addr>,
	#[serde(default)]
	pub cc: Vec<Addr>,
	/// Written only when `include_bcc` is true (a stored draft). Never for the copy that is sent.
	#[serde(default)]
	pub bcc: Vec<Addr>,
	#[serde(default)]
	pub include_bcc: bool,
	#[serde(default)]
	pub reply_to: Vec<Addr>,
	pub sender: Option<Addr>,
	pub subject: Option<String>,
	/// Unix seconds.
	pub sent_at: i64,
	#[serde(default)]
	pub in_reply_to: Vec<String>,
	#[serde(default)]
	pub references: Vec<String>,
	pub text_body: Option<String>,
	pub html_body: Option<String>,
	#[serde(default)]
	pub attachments: Vec<Attachment>,
	/// Extra raw headers (name, value), for example `List-Unsubscribe` is never needed but
	/// `X-Mailer` might be.
	#[serde(default)]
	pub headers: Vec<(String, String)>,
}

fn address_list(list: &[Addr]) -> Address<'static> {
	let items: Vec<Address<'static>> = list
		.iter()
		.map(|a| match &a.name {
			Some(n) if !n.is_empty() => Address::from((n.clone(), a.email.clone())),
			_ => Address::from(a.email.clone()),
		})
		.collect();
	Address::from(items)
}

fn check_header_safe(s: &str) -> Result<(), String> {
	if s.contains(['\r', '\n', '\0']) { Err("header value contains a line break or NUL".into()) } else { Ok(()) }
}

/// An addr-spec written bare into an address header: no whitespace, controls, or the
/// characters that would end it and start another address or a display name.
fn check_email(s: &str) -> Result<(), String> {
	if s.is_empty() || s.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | ',' | ';' | '"')) {
		Err(format!("invalid email address {s:?}"))
	} else {
		Ok(())
	}
}

/// A header field name: printable US-ASCII except colon (RFC 5322 section 3.6.8).
fn check_header_name(s: &str) -> Result<(), String> {
	if !s.is_empty() && s.bytes().all(|b| (33..=126).contains(&b) && b != b':') {
		Ok(())
	} else {
		Err(format!("invalid header name {s:?}"))
	}
}

/// A msg-id without its angle brackets: no brackets, whitespace or controls (RFC 5322 section 3.6.4).
fn check_msg_id(s: &str) -> Result<(), String> {
	if !s.is_empty() && !s.chars().any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>') {
		Ok(())
	} else {
		Err(format!("invalid message id {s:?}"))
	}
}

pub fn build_message(d: &Draft) -> Result<Vec<u8>, String> {
	if d.from.is_empty() {
		return Err("from is required".into());
	}
	// Every field that ends up in a header line is checked, so no value can start a new header.
	for a in d.from.iter().chain(&d.to).chain(&d.cc).chain(&d.bcc).chain(&d.reply_to).chain(d.sender.iter()) {
		check_email(&a.email)?;
		if let Some(n) = &a.name {
			check_header_safe(n)?;
		}
	}
	for (n, v) in &d.headers {
		check_header_name(n)?;
		check_header_safe(v)?;
	}
	for id in std::iter::once(&d.message_id).chain(&d.in_reply_to).chain(&d.references) {
		check_msg_id(id)?;
	}
	for a in &d.attachments {
		check_header_safe(&a.r#type)?;
		if !a.r#type.split(';').next().is_some_and(|t| t.trim().contains('/')) {
			return Err(format!("invalid attachment type {:?}", a.r#type));
		}
		if let Some(n) = &a.name {
			check_header_safe(n)?;
		}
		if let Some(c) = &a.cid {
			check_msg_id(c)?;
		}
	}
	if let Some(s) = &d.subject {
		check_header_safe(s)?;
	}

	let mut b = MessageBuilder::new()
		.message_id(d.message_id.clone())
		.from(address_list(&d.from))
		.date(d.sent_at);
	if !d.to.is_empty() {
		b = b.to(address_list(&d.to));
	}
	if !d.cc.is_empty() {
		b = b.cc(address_list(&d.cc));
	}
	if d.include_bcc && !d.bcc.is_empty() {
		b = b.bcc(address_list(&d.bcc));
	}
	if !d.reply_to.is_empty() {
		b = b.reply_to(address_list(&d.reply_to));
	}
	if let Some(s) = &d.sender {
		b = b.sender(address_list(std::slice::from_ref(s)));
	}
	if let Some(s) = &d.subject {
		b = b.subject(s.clone());
	}
	if !d.in_reply_to.is_empty() {
		b = b.in_reply_to(d.in_reply_to.clone());
	}
	if !d.references.is_empty() {
		b = b.references(d.references.clone());
	}
	for (n, v) in &d.headers {
		b = b.header(n.clone(), Raw::new(v.clone()));
	}
	match (&d.text_body, &d.html_body) {
		(None, None) => b = b.text_body(String::new()),
		(t, h) => {
			if let Some(t) = t {
				b = b.text_body(t.clone());
			}
			if let Some(h) = h {
				b = b.html_body(h.clone());
			}
		}
	}
	let engine = base64::engine::general_purpose::STANDARD;
	for a in &d.attachments {
		let data = engine.decode(a.data.as_bytes()).map_err(|e| format!("attachment data: {e}"))?;
		b = if a.inline {
			let cid = a.cid.clone().ok_or("inline attachment needs a cid")?;
			b.inline(a.r#type.clone(), cid, data)
		} else {
			b.attachment(a.r#type.clone(), a.name.clone().unwrap_or_else(|| "attachment".into()), data)
		};
	}
	b.write_to_vec().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::parse::parse_message;

	fn addr(e: &str) -> Addr {
		Addr { name: None, email: e.into() }
	}

	#[test]
	fn round_trips_through_parser() {
		let d = Draft {
			message_id: "m1@example.test".into(),
			from: vec![Addr { name: Some("Alex".into()), email: "alex@example.test".into() }],
			to: vec![addr("ann@example.com")],
			bcc: vec![addr("hidden@example.com")],
			subject: Some("Re: Lunch".into()),
			sent_at: 1_796_464_800,
			in_reply_to: vec!["a0@example.com".into()],
			references: vec!["z@example.com".into(), "a0@example.com".into()],
			text_body: Some("Noon works.".into()),
			attachments: vec![Attachment {
				r#type: "text/csv".into(),
				name: Some("t.csv".into()),
				cid: None,
				inline: false,
				data: "YSxi".into(),
			}],
			..Default::default()
		};
		let raw = build_message(&d).unwrap();
		let text = String::from_utf8_lossy(&raw);
		assert!(!text.contains("hidden@example.com"), "bcc must not be written by default");
		let p = parse_message(&raw, 1024, crate::parse::MAX_PARSED_BYTES).unwrap();
		assert_eq!(p.message_id, Some(vec!["m1@example.test".into()]));
		assert_eq!(p.in_reply_to, Some(vec!["a0@example.com".into()]));
		assert_eq!(p.from.unwrap()[0].name.as_deref(), Some("Alex"));
		assert!(p.search_text.contains("Noon works."));
		assert!(p.has_attachment);
	}

	#[test]
	fn rejects_an_empty_address() {
		let d = Draft { message_id: "m@x".into(), from: vec![addr("a@x")], to: vec![addr("")], ..Default::default() };
		assert!(build_message(&d).is_err());
	}

	#[test]
	fn rejects_header_injection() {
		let d = Draft {
			message_id: "m@x".into(),
			from: vec![addr("a@x")],
			subject: Some("hi\r\nBcc: evil@x".into()),
			..Default::default()
		};
		assert!(build_message(&d).is_err());
	}

	#[test]
	fn rejects_injection_in_every_header_field() {
		let base = || Draft { message_id: "m@x".into(), from: vec![addr("a@x")], ..Default::default() };
		let inj = "x@y\r\nBcc: evil@attacker.example";
		let att = |t: &str, name: Option<&str>, cid: Option<&str>| Attachment {
			r#type: t.into(),
			name: name.map(Into::into),
			cid: cid.map(Into::into),
			..Default::default()
		};
		let cases: Vec<Draft> = vec![
			Draft { message_id: inj.into(), ..base() },
			Draft { message_id: "a b@x".into(), ..base() },
			Draft { message_id: "<m@x>".into(), ..base() },
			Draft { in_reply_to: vec![inj.into()], ..base() },
			Draft { references: vec![inj.into()], ..base() },
			Draft { sender: Some(addr(inj)), ..base() },
			Draft { to: vec![addr("a@x>, <evil@attacker.example")], ..base() },
			Draft { cc: vec![addr("a@x,evil@attacker.example")], ..base() },
			Draft { to: vec![addr("a@x; b@y")], ..base() },
			Draft { to: vec![addr("\"a\"@x")], ..base() },
			Draft { headers: vec![("X-A: b\r\nBcc".into(), "v".into())], ..base() },
			Draft { headers: vec![("X A".into(), "v".into())], ..base() },
			Draft { attachments: vec![att("text/plain\r\nX-Injected: yes", None, None)], ..base() },
			Draft { attachments: vec![att("plain", None, None)], ..base() },
			Draft { attachments: vec![att("text/plain", Some(inj), None)], ..base() },
			Draft { attachments: vec![att("image/png", None, Some(inj))], ..base() },
		];
		for (i, d) in cases.iter().enumerate() {
			assert!(build_message(d).is_err(), "case {i} was accepted");
		}
		assert!(build_message(&base()).is_ok());
	}

	#[test]
	fn writes_bcc_for_stored_drafts() {
		let d = Draft {
			message_id: "m@x".into(),
			from: vec![addr("a@x")],
			bcc: vec![addr("b@x")],
			include_bcc: true,
			..Default::default()
		};
		assert!(String::from_utf8_lossy(&build_message(&d).unwrap()).contains("b@x"));
	}
}
