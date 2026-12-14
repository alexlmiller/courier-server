// SPDX-License-Identifier: AGPL-3.0-only
//! mailcore: pure MIME functions for the Worker, compiled to wasm32.
//!
//! ABI: the host copies input into memory from `mc_alloc`, calls a function, and gets back a
//! pointer to a result buffer laid out as `[u32 LE length][u8 status][bytes]`, where `length`
//! counts the bytes after the status: `0` is a result, `1` an error message. The host frees every
//! buffer with `mc_free(ptr, length + 5)`. Allocation failure aborts, so no pointer is ever null.

mod build;
mod cal;
mod parse;

pub use build::{Draft, build_message};
pub use parse::{MAX_PARSED_BYTES, ParsedEmail, body_value, html_bodies, nested_part_count, parse_message, parse_outbound, part_bytes};

use std::alloc::{Layout, alloc, dealloc, handle_alloc_error};

#[unsafe(no_mangle)]
pub extern "C" fn mc_alloc(len: usize) -> *mut u8 {
	if len == 0 {
		return std::ptr::NonNull::dangling().as_ptr();
	}
	let layout = Layout::from_size_align(len, 1).unwrap_or_else(|_| handle_alloc_error(Layout::new::<u8>()));
	let ptr = unsafe { alloc(layout) };
	if ptr.is_null() {
		handle_alloc_error(layout);
	}
	ptr
}

#[unsafe(no_mangle)]
pub extern "C" fn mc_free(ptr: *mut u8, len: usize) {
	if len != 0 {
		unsafe { dealloc(ptr, Layout::from_size_align_unchecked(len, 1)) }
	}
}

fn input<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
	if len == 0 { &[] } else { unsafe { std::slice::from_raw_parts(ptr, len) } }
}

const OK: u8 = 0;
const ERR: u8 = 1;

fn framed(status: u8, bytes: &[u8]) -> *mut u8 {
	let out = mc_alloc(bytes.len() + 5);
	unsafe {
		std::ptr::copy_nonoverlapping((bytes.len() as u32).to_le_bytes().as_ptr(), out, 4);
		*out.add(4) = status;
		std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.add(5), bytes.len());
	}
	out
}

fn output(bytes: &[u8]) -> *mut u8 {
	framed(OK, bytes)
}

fn error(msg: &str) -> *mut u8 {
	framed(ERR, msg.as_bytes())
}

/// Parse raw MIME. Returns JSON (`ParsedEmail`). `max_text` caps the extracted search text in bytes;
/// `max_parsed` is the budget for the rest (0: none).
#[unsafe(no_mangle)]
pub extern "C" fn mc_parse(ptr: *const u8, len: usize, max_text: u32, max_parsed: u32) -> *mut u8 {
	match parse_message(input(ptr, len), max_text as usize, max_parsed as usize) {
		Some(parsed) => output(&serde_json::to_vec(&parsed).unwrap_or_default()),
		None => error("unparseable message"),
	}
}

/// The parse sending reads (`parse_outbound`): every part and address, essential header fields
/// only. Returns JSON (`ParsedEmail`).
#[unsafe(no_mangle)]
pub extern "C" fn mc_parse_outbound(ptr: *const u8, len: usize) -> *mut u8 {
	match parse_outbound(input(ptr, len)) {
		Some(parsed) => output(&serde_json::to_vec(&parsed).unwrap_or_default()),
		None => error("unparseable message"),
	}
}

/// Decoded text of one part, capped at `max_bytes` (0 = no cap). Returns JSON
/// `{"value": string, "isTruncated": bool, "isEncodingProblem": bool}`.
#[unsafe(no_mangle)]
pub extern "C" fn mc_body_value(ptr: *const u8, len: usize, part_id: u32, max_bytes: u32) -> *mut u8 {
	match body_value(input(ptr, len), part_id, max_bytes as usize) {
		Some(v) => output(&serde_json::to_vec(&v).unwrap_or_default()),
		None => error("no such text part"),
	}
}

/// Decoded text of the HTML body parts, `max_total` bytes across all of them. Returns a JSON
/// array of strings.
#[unsafe(no_mangle)]
pub extern "C" fn mc_html_bodies(ptr: *const u8, len: usize, max_total: u32) -> *mut u8 {
	match html_bodies(input(ptr, len), max_total as usize) {
		Some(v) => output(&serde_json::to_vec(&v).unwrap_or_default()),
		None => error("unparseable message"),
	}
}

/// `nested_part_count`: JSON number, or an error when the part isn't a nested message whose own
/// parse numbers the same parts.
#[unsafe(no_mangle)]
pub extern "C" fn mc_nested_part_count(ptr: *const u8, len: usize, part_id: u32) -> *mut u8 {
	match nested_part_count(input(ptr, len), part_id) {
		Some(n) => output(n.to_string().as_bytes()),
		None => error("not a nested message"),
	}
}

/// Transfer-decoded bytes of one part (for blob download).
#[unsafe(no_mangle)]
pub extern "C" fn mc_part_bytes(ptr: *const u8, len: usize, part_id: u32) -> *mut u8 {
	match part_bytes(input(ptr, len), part_id) {
		Some(b) => output(&b),
		None => error("no such part"),
	}
}

/// Build MIME from a JSON `Draft`.
#[unsafe(no_mangle)]
pub extern "C" fn mc_build(ptr: *const u8, len: usize) -> *mut u8 {
	let draft: Draft = match serde_json::from_slice(input(ptr, len)) {
		Ok(d) => d,
		Err(e) => return error(&format!("invalid draft: {e}")),
	};
	match build_message(&draft) {
		Ok(bytes) => output(&bytes),
		Err(e) => error(&e),
	}
}

/// Exact bounds of an iCalendar object. Returns JSON `{"start": secs|null, "end": secs|null}`.
#[unsafe(no_mangle)]
pub extern "C" fn mc_ical_bounds(ptr: *const u8, len: usize) -> *mut u8 {
	let Ok(ics) = std::str::from_utf8(input(ptr, len)) else { return error("not UTF-8") };
	match cal::bounds(ics) {
		Ok(b) => output(&serde_json::to_vec(&b).unwrap_or_default()),
		Err(e) => error(&e),
	}
}

/// Instances in a range, and optionally the expanded text. Input and output are JSON
/// (`cal::ExpandRequest`, `cal::Expanded`).
#[unsafe(no_mangle)]
pub extern "C" fn mc_ical_expand(ptr: *const u8, len: usize) -> *mut u8 {
	let req: cal::ExpandRequest = match serde_json::from_slice(input(ptr, len)) {
		Ok(r) => r,
		Err(e) => return error(&format!("invalid request: {e}")),
	};
	match cal::expand(&req) {
		Ok(x) => output(&serde_json::to_vec(&x).unwrap_or_default()),
		Err(e) => error(&e),
	}
}
