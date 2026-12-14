// SPDX-License-Identifier: AGPL-3.0-only
//! iCalendar time math on top of calcard: exact bounds and recurrence expansion
//! (RFC 4791 sections 9.6.5 and 9.9). Floating times are read as UTC.

use calcard::common::PartialDateTime;
use calcard::common::timezone::Tz;
use calcard::icalendar::timezone::TzResolver;
use calcard::icalendar::{
	ICalendar, ICalendarComponent, ICalendarComponentType, ICalendarEntry, ICalendarParameter,
	ICalendarParameterName, ICalendarParameterValue, ICalendarPeriod, ICalendarProperty, ICalendarValue,
	ICalendarDuration, ICalendarFrequency, ICalendarRecurrenceRule, ICalendarValueType,
};
use chrono::{DateTime, Datelike, LocalResult, NaiveDateTime, Offset, TimeDelta, TimeZone};
use std::cell::Cell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Instances examined per object, counted from the start of the series. A request that reaches
/// past the last one examined comes back with `complete: false` instead of silently missing
/// instances. README "Calendars and contacts" states the limit.
pub const MAX_INSTANCES: usize = 20_000;

#[derive(Deserialize)]
pub struct ExpandRequest {
	pub ics: String,
	/// Unix seconds, inclusive.
	pub start: i64,
	/// Unix seconds, exclusive.
	pub end: i64,
	/// Also return the expanded iCalendar text (CALDAV:expand).
	#[serde(default)]
	pub expand: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Instance {
	pub start: i64,
	pub end: i64,
	/// The RECURRENCE-ID of this instance, in Unix seconds, when it belongs to a series.
	pub rid: Option<i64>,
}

#[derive(Serialize, Debug)]
pub struct Expanded {
	pub instances: Vec<Instance>,
	pub ics: Option<String>,
	/// False when the instance limit ended expansion before the end of the requested range.
	pub complete: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Bounds {
	pub start: Option<i64>,
	/// `None` when the series has no end (or passes `MAX_INSTANCES`).
	pub end: Option<i64>,
}

fn parse(ics: &str) -> Result<ICalendar, String> {
	let ical = ICalendar::parse(ics).map_err(|_| "invalid iCalendar".to_string())?;
	check_rules(&ical)?;
	Ok(ical)
}

fn is_date_only(comp: &ICalendarComponent, name: ICalendarProperty) -> bool {
	comp.entries.iter().any(|e| {
		e.name == name
			&& (e.params.iter().any(|p| {
				p.name == ICalendarParameterName::Value
					&& p.value == ICalendarParameterValue::Value(ICalendarValueType::Date)
			}) || matches!(e.values.first(), Some(ICalendarValue::PartialDateTime(d)) if d.hour.is_none()))
	})
}

fn has_rrule(c: &ICalendarComponent) -> bool {
	c.component_type.has_time_ranges() && c.entries.iter().any(|e| e.name == ICalendarProperty::Rrule)
}

/// Most RRULE properties one object may carry. Each rule may spend calcard's 100,000 empty
/// iterations before giving up, outside the instance budget.
pub const MAX_RULES: usize = 10;

/// An upper bound on the steps one period of the rule generates. calcard builds a whole period
/// (the days of the period times BYHOUR x BYMINUTE x BYSECOND) before the instance limit is
/// applied, so a rule like `FREQ=YEARLY;BYHOUR=0,..,23;BYMINUTE=0,..,59;BYSECOND=0,..,59` would
/// allocate tens of millions of steps at once.
fn period_size(r: &ICalendarRecurrenceRule) -> u64 {
	use ICalendarFrequency::*;
	fn distinct<T: Ord + Clone>(v: &[T]) -> u64 {
		let mut v = v.to_vec();
		v.sort();
		v.dedup();
		v.len() as u64
	}
	let yearly = r.freq == Yearly;
	let mut days: u64 = match r.freq {
		Yearly => 366,
		Monthly => 31,
		Weekly => 7,
		_ => 1,
	};
	if days > 1 {
		let months = if !yearly { 1 } else if r.bymonth.is_empty() { 12 } else { distinct(&r.bymonth).min(12) };
		if yearly && !r.bymonth.is_empty() {
			days = days.min(months * 31);
		}
		if !r.bymonthday.is_empty() {
			days = days.min(months * distinct(&r.bymonthday));
		}
		if !r.byyearday.is_empty() {
			days = days.min(distinct(&r.byyearday));
		}
		if yearly && !r.byweekno.is_empty() {
			days = days.min(distinct(&r.byweekno) * 7);
		}
		if !r.byday.is_empty() {
			// calcard ignores the ordinal of a WEEKLY BYDAY (RFC 5545 section 3.3.10 forbids it)
			// and keeps every matching day, so `1MO` counts as a whole week.
			let per = |ordinal: bool| match (r.freq, ordinal) {
				(Yearly, true) => if r.bymonth.is_empty() { 1 } else { months },
				(Yearly, false) => if r.bymonth.is_empty() { 53 } else { months * 5 },
				(Weekly, true) => 7,
				(Monthly, true) | (Weekly, false) => 1,
				_ => 5,
			};
			let mut byday = r.byday.clone();
			byday.sort();
			byday.dedup();
			days = days.min(byday.iter().map(|d| per(d.ordwk.is_some())).sum());
		}
	}
	let factor = |v: &[u8], applies: bool| if applies && !v.is_empty() { distinct(v) } else { 1 };
	days.saturating_mul(factor(&r.byhour, r.freq < Hourly))
		.saturating_mul(factor(&r.byminute, r.freq < Minutely))
		.saturating_mul(factor(&r.bysecond, r.freq < Secondly))
}

/// Why a rule is refused before expansion, if it is. calcard gives up on a rule only after
/// 100,000 periods without an instance, each period built in full, so a rule that can never match
/// (February 30) or matches rarely at a sub-daily frequency costs that many periods per call.
fn refused(r: &ICalendarRecurrenceRule) -> Option<&'static str> {
	if period_size(r) > MAX_INSTANCES as u64 {
		return Some("recurrence rule generates too many instances per period");
	}
	let longest = |m: u8| match m {
		2 => 29,
		4 | 6 | 9 | 11 => 30,
		_ => 31,
	};
	if !r.bymonth.is_empty()
		&& !r.bymonthday.is_empty()
		&& r.bymonth.iter().all(|m| r.bymonthday.iter().all(|d| d.unsigned_abs() > longest(m.month())))
	{
		return Some("recurrence rule names a day its months don't have");
	}
	if r.freq >= ICalendarFrequency::Hourly
		&& !(r.bymonth.is_empty() && r.bymonthday.is_empty() && r.byyearday.is_empty() && r.byweekno.is_empty())
	{
		return Some("FREQ=HOURLY, MINUTELY and SECONDLY don't take BYMONTH, BYMONTHDAY, BYYEARDAY or BYWEEKNO");
	}
	// A sub-daily period is one hour, minute or second, and calcard rebuilds its BYMINUTE x
	// BYSECOND times for each one, matching or not. BYDAY or BYSETPOS can leave every period of
	// the rule empty (INTERVAL=168 from a Monday with BYDAY=TU), and then all 100,000 periods are
	// built: 15 s for one rule. Without them every sub-daily period has a day to match in.
	if r.freq >= ICalendarFrequency::Hourly && !(r.byday.is_empty() && r.bysetpos.is_empty()) {
		return Some("FREQ=HOURLY, MINUTELY and SECONDLY don't take BYDAY or BYSETPOS");
	}
	None
}

/// Refuses an object whose rules could cost more than the instance limit allows, before anything
/// expands it: a rule `refused` names, or more than `MAX_RULES` rules.
fn check_rules(ical: &ICalendar) -> Result<(), String> {
	let mut rules = 0;
	for c in ical.components.iter().filter(|c| c.component_type.has_time_ranges()) {
		for e in c.entries.iter().filter(|e| matches!(e.name, ICalendarProperty::Rrule | ICalendarProperty::Exrule)) {
			rules += 1;
			for v in &e.values {
				if let ICalendarValue::RecurrenceRule(r) = v
					&& let Some(why) = refused(r)
				{
					return Err(why.into());
				}
			}
		}
	}
	if rules > MAX_RULES { Err(format!("more than {MAX_RULES} recurrence rules")) } else { Ok(()) }
}

/// Unix seconds of a local time in `tz` (RFC 5545 section 3.3.5): a time a forward change skips is
/// read with the offset before the change, so it moves forward by the gap, and a time that occurs
/// twice is its first occurrence.
fn local_instant(tz: Tz, local: NaiveDateTime) -> i64 {
	match tz.from_local_datetime(&local) {
		LocalResult::Single(t) => t.timestamp(),
		LocalResult::Ambiguous(a, b) => a.timestamp().min(b.timestamp()),
		LocalResult::None => {
			let before = tz.offset_from_utc_datetime(&(local - TimeDelta::days(1))).fix().local_minus_utc();
			(local - TimeDelta::seconds(before.into())).and_utc().timestamp()
		}
	}
}

/// A zone defined by a VTIMEZONE calcard can't name (RFC 5545 section 3.6.5): its offset changes,
/// as UTC instants, from the onsets of its STANDARD and DAYLIGHT observances.
struct Custom {
	/// The offset before the first change.
	initial: i32,
	/// (UTC instant of a change, offset from then on), sorted.
	changes: Vec<(i64, i32)>,
	/// Every offset the zone uses.
	offsets: Vec<i32>,
}

impl Custom {
	fn offset_at(&self, utc: i64) -> i32 {
		match self.changes.partition_point(|&(at, _)| at <= utc) {
			0 => self.initial,
			n => self.changes[n - 1].1,
		}
	}
}

#[derive(Clone)]
enum Zone {
	/// calcard's: UTC, a fixed offset or an IANA zone.
	Known(Tz),
	Custom(Rc<Custom>),
}

impl Zone {
	const UTC: Zone = Zone::Known(Tz::UTC);

	/// True when the offset changes, so a local time can be skipped, repeated, or move against
	/// UTC by up to the size of a change.
	fn varies(&self) -> bool {
		match self {
			Zone::Known(tz) => matches!(tz, Tz::Tz(_)) && *tz != Tz::UTC,
			Zone::Custom(c) => c.offsets.len() > 1,
		}
	}

	/// The most two offsets of the zone differ by: UTC offsets span -12:00 to +14:00 for a named
	/// zone.
	fn swing(&self) -> i64 {
		match self {
			_ if !self.varies() => 0,
			Zone::Known(_) => 26 * 3600,
			Zone::Custom(c) => {
				let (lo, hi) = (c.offsets.first().copied().unwrap_or(0), c.offsets.last().copied().unwrap_or(0));
				i64::from(hi - lo)
			}
		}
	}

	fn offset_at(&self, utc: i64) -> i32 {
		match self {
			Zone::Known(tz) => DateTime::from_timestamp(utc, 0)
				.map_or(0, |t| tz.offset_from_utc_datetime(&t.naive_utc()).fix().local_minus_utc()),
			Zone::Custom(c) => c.offset_at(utc),
		}
	}

	/// The least and greatest offsets in effect in the two days up to `at`. A time at or before
	/// `at` has a wall time at most `at` plus the greatest (offsets stay within a day of UTC), and
	/// a wall time past the one of `at` resolves to no earlier than `at` minus their difference.
	fn offsets_before(&self, at: i64) -> (i32, i32) {
		const WINDOW: i64 = 2 * 86400;
		let here = self.offset_at(at);
		if !self.varies() {
			return (here, here);
		}
		let seen: Vec<i32> = match self {
			Zone::Custom(c) => c
				.changes
				.iter()
				.filter(|&&(t, _)| t > at - WINDOW && t <= at)
				.map(|&(_, o)| o)
				.chain([c.offset_at(at - WINDOW), here])
				.collect(),
			// calcard's zones don't list their changes: every quarter hour finds each one.
			Zone::Known(_) => (0..=WINDOW / 900).map(|i| self.offset_at(at - i * 900)).collect(),
		};
		(seen.iter().copied().min().unwrap_or(here), seen.iter().copied().max().unwrap_or(here))
	}

	/// As `local_instant`, in this zone.
	fn local_instant(&self, local: NaiveDateTime) -> i64 {
		match self {
			Zone::Known(tz) => local_instant(*tz, local),
			Zone::Custom(c) => {
				let wall = local.and_utc().timestamp();
				let valid = c.offsets.iter().map(|&o| wall - i64::from(o)).filter(|&t| c.offset_at(t) as i64 == wall - t);
				valid.min().unwrap_or_else(|| wall - i64::from(c.offset_at(wall - 86400)))
			}
		}
	}
}

/// Most observances one VTIMEZONE may have.
const MAX_OBSERVANCES: usize = 32;
/// Onsets the observance rules of one object may produce in all.
const MAX_ZONE_STEPS: usize = 10_000;
/// Most VTIMEZONEs one object may define for this server to follow, and observance rules among
/// them. A zone past either limit, or with an observance this server can't follow, is
/// unsupported: read by its TZID name if calcard knows it, else as UTC, and never complete.
const MAX_CUSTOM_ZONES: usize = 16;
const MAX_ZONE_RULES: usize = 32;
/// Onsets charged per observance rule, whatever it yields: a rule that matches rarely still costs
/// calcard a period per year up to the horizon.
const ZONE_RULE_COST: usize = 200;
/// Observance rules start no earlier than this year: Outlook writes 1601, and the years before
/// the events in question only cost steps.
const ZONE_FIRST_YEAR: u16 = 1900;

/// What the custom zones of one object may still spend.
struct ZoneBudget {
	steps: usize,
	rules: usize,
	zones: usize,
}

/// Seconds east of UTC of a TZOFFSETFROM or TZOFFSETTO value.
fn utc_offset(c: &ICalendarComponent, name: ICalendarProperty) -> Option<i32> {
	let Some(ICalendarValue::PartialDateTime(d)) = c.property(&name)?.values.first() else { return None };
	let secs = i32::from(d.tz_hour?) * 3600 + i32::from(d.tz_minute.unwrap_or(0)) * 60;
	(secs <= 24 * 3600).then_some(if d.tz_minus { -secs } else { secs })
}

/// True for an observance rule this server follows: yearly, by month, day of month and weekday
/// only. BYYEARDAY, BYWEEKNO and BYSETPOS can leave every period empty, which costs calcard
/// 100,000 periods, and sub-daily parts make many onsets a day; no real zone uses them.
fn plain_observance_rule(r: &ICalendarRecurrenceRule) -> bool {
	r.freq == ICalendarFrequency::Yearly
		&& r.byyearday.is_empty()
		&& r.byweekno.is_empty()
		&& r.bysetpos.is_empty()
		&& r.byhour.is_empty()
		&& r.byminute.is_empty()
		&& r.bysecond.is_empty()
		&& refused(r).is_none()
}

/// The zone a custom VTIMEZONE defines, or `None` when this server can't follow it: an
/// observance without offsets or start, a rule `plain_observance_rule` refuses, or more onsets or
/// rules than `budget` has left. An observance's DTSTART is an onset only when its rule produces
/// it (or it has no rule): Outlook's `16010101T020000` beside `BYMONTH=11` is not a change.
fn custom_zone(ical: &ICalendar, vtz: &ICalendarComponent, budget: &mut ZoneBudget) -> Option<Custom> {
	let observances: Vec<&ICalendarComponent> = vtz
		.component_ids
		.iter()
		.filter_map(|&i| ical.components.get(i as usize))
		.filter(|o| matches!(o.component_type, ICalendarComponentType::Standard | ICalendarComponentType::Daylight))
		.collect();
	if observances.is_empty() || observances.len() > MAX_OBSERVANCES || budget.zones == 0 {
		return None;
	}
	budget.zones -= 1;
	let mut changes = Vec::new();
	let mut first: Option<(i64, i32)> = None;
	for o in observances {
		let from = utc_offset(o, ICalendarProperty::Tzoffsetfrom)?;
		let to = utc_offset(o, ICalendarProperty::Tzoffsetto)?;
		let Some(ICalendarValue::PartialDateTime(start)) = o.property(&ICalendarProperty::Dtstart)?.values.first() else {
			return None;
		};
		// Onsets are local times before the change, that is in TZOFFSETFROM.
		let onset = |d: &PartialDateTime| -> Option<i64> {
			let r = d.to_date_time()?;
			let wall = r.date_time.and_utc().timestamp();
			Some(match r.offset {
				Some(off) => wall - i64::from(off.local_minus_utc()),
				None => wall - i64::from(from),
			})
		};
		let start_onset = onset(start)?;
		let mut onsets = Vec::new();
		for e in o.entries.iter().filter(|e| e.name == ICalendarProperty::Rdate) {
			for v in &e.values {
				if let ICalendarValue::PartialDateTime(d) = v {
					onsets.push(onset(d)?);
				}
			}
		}
		if let Some(e) = o.entries.iter().find(|e| e.name == ICalendarProperty::Rrule) {
			let Some(ICalendarValue::RecurrenceRule(rule)) = e.values.first() else { return None };
			if !plain_observance_rule(rule) || budget.rules == 0 {
				return None;
			}
			budget.rules -= 1;
			let mut rule = (**rule).clone();
			let until_year = rule.until.as_ref().and_then(|u| u.year);
			let mut dtstart = (**start).clone();
			dtstart.tz_hour = None;
			dtstart.tz_minute = None;
			dtstart.tz_minus = false;
			let wall = dtstart.to_date_time()?.date_time.and_utc().timestamp();
			rule.until = match rule.until.take() {
				Some(u) if u.year.is_some_and(|y| y < HORIZON_YEAR) => {
					let at = onset(&u)?;
					Some(if u.has_time() { PartialDateTime::from_naive_timestamp(at + i64::from(from)) } else { u })
				}
				_ => Some(HORIZON),
			};
			// A yearly rule without COUNT repeats the same way from any year in its phase, so it
			// starts late, by whole intervals: one interval before the last year in phase up to
			// `ZONE_FIRST_YEAR` (or up to UNTIL's year, for a rule that ended before then) in which
			// it matches. That keeps the last onset at or before the cutoff, wherever in the year
			// the rule falls against DTSTART's month and day, so the change in effect from then on
			// is kept, even when the next year in phase is past the horizon or the rule has ended.
			// A sparse rule can skip years, so its last matching year is looked for.
			let mut moved = false;
			if let Some(y) = dtstart.year.filter(|&y| y < ZONE_FIRST_YEAR)
				&& rule.count.is_none()
				&& !(dtstart.month == Some(2) && dtstart.day == Some(29))
			{
				let n = i64::from(rule.interval.unwrap_or(1).max(1));
				let end = until_year.map_or(ZONE_FIRST_YEAR - 1, |u| u.min(ZONE_FIRST_YEAR - 1));
				let (y, end) = (i64::from(y), i64::from(end));
				if end >= y {
					let mut last = y + (end - y) / n * n;
					if sparse_observance_rule(&rule, &dtstart) {
						last = last_matching_year(&dtstart, &rule, y, last, n, budget)?.unwrap_or(last);
					}
					let first = (last - n).max(y);
					moved = first != y;
					dtstart.year = Some(first as u16);
				}
			}
			let limit = budget.steps.min(MAX_ZONE_STEPS);
			let cal = single_rule(dtstart, rule);
			let steps = cal.expand_dates(Tz::UTC, limit).events;
			let cost = steps.len().max(ZONE_RULE_COST);
			if steps.len() >= limit || cost > budget.steps {
				return None;
			}
			budget.steps -= cost;
			let walls: Vec<i64> = steps.iter().map(|ev| ev.start.naive_utc().and_utc().timestamp()).collect();
			// calcard yields only the times the rule matches, so DTSTART is among them when it is
			// an onset. A start moved toward `ZONE_FIRST_YEAR` only gave up changes before its last one.
			if !moved && walls.first() == Some(&wall) {
				onsets.push(start_onset);
			}
			onsets.extend(walls.iter().map(|w| w - i64::from(from)));
		} else {
			onsets.push(start_onset);
		}
		push_changes(&onsets, from, to, &mut first, &mut changes);
	}
	changes.sort_by_key(|&(at, _)| at);
	changes.dedup_by_key(|&mut (at, _)| at);
	let initial = first?.1;
	let mut offsets: Vec<i32> = changes.iter().map(|&(_, o)| o).chain([initial]).collect();
	offsets.sort();
	offsets.dedup();
	Some(Custom { initial, changes, offsets })
}

/// True for an observance rule that may not match in some years of its phase: weekdays and days
/// of the month together (Mondays that are March 1), a day not every month has, or a fifth or
/// later weekday.
fn sparse_observance_rule(r: &ICalendarRecurrenceRule, dtstart: &PartialDateTime) -> bool {
	(!r.byday.is_empty() && !r.bymonthday.is_empty())
		|| r.bymonthday.iter().any(|d| d.unsigned_abs() > 28)
		|| r.byday.iter().any(|d| d.ordwk.is_some_and(|o| o.unsigned_abs() > 4))
		|| (r.byday.is_empty() && r.bymonthday.is_empty() && dtstart.day.is_some_and(|d| d > 28))
}

/// The last year in phase, from `first` up to `last` (both in phase, `n` apart), in which the
/// observance rule matches, or `None` when it matches in none of them. Windows of years are tried
/// backward from `last`, doubling in size, and stop after a whole Gregorian cycle: the years in
/// phase repeat their calendars after `400 / gcd(n, 400)` of them. `None` from the function when
/// the budget runs out.
fn last_matching_year(
	dtstart: &PartialDateTime,
	rule: &ICalendarRecurrenceRule,
	first: i64,
	last: i64,
	n: i64,
	budget: &mut ZoneBudget,
) -> Option<Option<i64>> {
	let gcd = |mut a: i64, mut b: i64| {
		while b != 0 {
			(a, b) = (b, a % b);
		}
		a
	};
	let cycle = 400 / gcd(n, 400) + 1;
	let (mut hi, mut span, mut seen) = (last, 8i64, 0i64);
	loop {
		let lo = (hi - (span - 1) * n).max(first);
		let mut start = dtstart.clone();
		start.year = Some(lo as u16);
		let mut probe = rule.clone();
		let year_end = PartialDateTime {
			year: Some(hi as u16),
			month: Some(12),
			day: Some(31),
			hour: Some(23),
			minute: Some(59),
			second: Some(59),
			..Default::default()
		};
		if probe.until.as_ref().is_none_or(|u| u.year.is_none_or(|y| i64::from(y) > hi)) {
			probe.until = Some(year_end);
		}
		let limit = budget.steps.min(MAX_ZONE_STEPS);
		let steps = single_rule(start, probe).expand_dates(Tz::UTC, limit).events;
		if steps.len() >= limit {
			return None;
		}
		budget.steps -= steps.len().max(1).min(budget.steps);
		if let Some(ev) = steps.last() {
			return Some(Some(i64::from(ev.start.naive_utc().year())));
		}
		seen += (hi - lo) / n + 1;
		if lo == first || seen >= cycle {
			return Some(None);
		}
		hi = lo - n;
		span *= 2;
	}
}

/// Records an observance's onsets as changes to `to`, and the earliest onset with the offset
/// before it.
fn push_changes(onsets: &[i64], from: i32, to: i32, first: &mut Option<(i64, i32)>, changes: &mut Vec<(i64, i32)>) {
	for &at in onsets {
		if first.is_none_or(|(f, _)| at < f) {
			*first = Some((at, from));
		}
		changes.push((at, to));
	}
}

/// A calendar of one VEVENT with `start` (floating) and `rule`, for calcard to step through.
fn single_rule(start: PartialDateTime, rule: ICalendarRecurrenceRule) -> ICalendar {
	let entry = |name, value| ICalendarEntry { name, params: vec![], values: vec![value] };
	let mut params = vec![];
	if !start.has_time() {
		params.push(ICalendarParameter {
			name: ICalendarParameterName::Value,
			value: ICalendarParameterValue::Value(ICalendarValueType::Date),
		});
	}
	let mut dtstart = entry(ICalendarProperty::Dtstart, ICalendarValue::PartialDateTime(Box::new(start)));
	dtstart.params = params;
	ICalendar {
		components: vec![
			ICalendarComponent { component_type: ICalendarComponentType::VCalendar, entries: vec![], component_ids: vec![1] },
			ICalendarComponent {
				component_type: ICalendarComponentType::VEvent,
				entries: vec![dtstart, entry(ICalendarProperty::Rrule, ICalendarValue::RecurrenceRule(Box::new(rule)))],
				component_ids: vec![],
			},
		],
	}
}

/// TZID resolution for one object: the object's own VTIMEZONE when it defines the name (RFC 5545
/// section 3.6.5: the definition, not the name, says what the zone is), else calcard's names (IANA,
/// X-LIC-LOCATION, Microsoft's). A TZID neither defines is read as UTC and marks the object
/// `unsupported`, so expansion is never reported complete; so does one whose VTIMEZONE this server
/// can't follow.
struct Zones<'a> {
	tz: TzResolver<&'a str>,
	custom: HashMap<&'a str, Option<Zone>>,
	unsupported: Cell<bool>,
}

impl<'a> Zones<'a> {
	fn new(ical: &'a ICalendar) -> Self {
		let tz = ical.build_tz_resolver().with_default(Tz::UTC);
		// Only the zones that time-bearing components name are built.
		let named: HashSet<&str> = ical
			.components
			.iter()
			.filter(|c| c.component_type.has_time_ranges())
			.flat_map(|c| c.entries.iter().filter_map(|e| e.tz_id()))
			.collect();
		let mut budget = ZoneBudget { steps: MAX_ZONE_STEPS, rules: MAX_ZONE_RULES, zones: MAX_CUSTOM_ZONES };
		let mut custom = HashMap::new();
		for vtz in ical.timezones() {
			let Some(ICalendarValue::Text(name)) = vtz.property(&ICalendarProperty::Tzid).and_then(|e| e.values.first()) else {
				continue;
			};
			if named.contains(name.as_str()) && !custom.contains_key(name.as_str()) {
				let zone = custom_zone(ical, vtz, &mut budget).map(|c| Zone::Custom(Rc::new(c)));
				custom.insert(name.as_str(), zone);
			}
		}
		Zones { tz, custom, unsupported: Cell::new(false) }
	}

	fn get(&self, tzid: Option<&str>) -> Zone {
		let Some(name) = tzid else { return Zone::UTC };
		match self.custom.get(name) {
			Some(Some(z)) => return z.clone(),
			// Defined here in a way this server can't follow: the name is only a guess at what the
			// definition says, so times are read by it but nothing is reported complete.
			Some(None) => self.unsupported.set(true),
			None => {}
		}
		if let Some(tz) = self.tz.resolve(name) {
			return Zone::Known(tz);
		}
		self.unsupported.set(true);
		Zone::UTC
	}
}

/// Unix seconds of a DATE or DATE-TIME: with its UTC offset when it has one, else local to `zone`.
/// A DATE is floating, read as UTC.
fn value_instant(d: &PartialDateTime, zone: &Zone) -> Option<i64> {
	let r = d.to_date_time()?;
	Some(match r.offset {
		Some(off) => (r.date_time - TimeDelta::seconds(off.local_minus_utc().into())).and_utc().timestamp(),
		None if !d.has_time() => r.date_time.and_utc().timestamp(),
		None => zone.local_instant(r.date_time),
	})
}

/// The first value of a date or date-time property, in its TZID or else `fallback`'s zone.
fn entry_instant(e: &ICalendarEntry, zones: &Zones, fallback: Option<&str>) -> Option<i64> {
	let ICalendarValue::PartialDateTime(d) = e.values.first()? else { return None };
	value_instant(d, &zones.get(e.tz_id().or(fallback)))
}

/// The length of an instance. A DURATION's days and weeks are nominal (RFC 5545 section 3.3.6):
/// they move the local date in the start's zone and keep the time of day across an offset change.
#[derive(Clone)]
enum Length {
	Exact(i64),
	Nominal { days: i64, secs: i64, zone: Zone },
}

impl Length {
	fn of(d: &ICalendarDuration, zone: &Zone) -> Length {
		let days = i64::from(d.weeks) * 7 + i64::from(d.days);
		let secs = i64::from(d.hours) * 3600 + i64::from(d.minutes) * 60 + i64::from(d.seconds);
		if d.neg {
			Length::Exact(0)
		} else if days == 0 || !zone.varies() {
			Length::Exact(days * 86400 + secs)
		} else {
			Length::Nominal { days, secs, zone: zone.clone() }
		}
	}

	/// The end of an instance starting at `start`, never before it.
	fn end(&self, start: i64) -> i64 {
		match self {
			Length::Exact(d) => start + d,
			Length::Nominal { days, secs, zone } => {
				let wall = start + i64::from(zone.offset_at(start)) + days * 86400;
				let local = DateTime::from_timestamp(wall, 0).map(|t| t.naive_utc());
				local.map_or(start + days * 86400, |l| zone.local_instant(l)) + secs
			}
		}
		.max(start)
	}
}

/// Facts about one time-bearing component, computed once from the original text.
struct CompFacts {
	/// The resolved start, from `start_entry`.
	start: i64,
	/// Length of each instance.
	duration: Length,
	/// The zone of the start's wall time: UTC for a DATE or UTC start.
	zone: Zone,
	/// The rule's steps: its start as a wall time (floating), and the zone that resolves them.
	steps: Option<(PartialDateTime, Zone)>,
	/// RDATE starts, with the end of a period.
	rdates: Vec<(i64, Option<i64>)>,
	exdates: HashSet<i64>,
	rid: Option<i64>,
	recurrent: bool,
	is_override: bool,
	/// The override has RECURRENCE-ID;RANGE=THISANDFUTURE (RFC 5545 section 3.8.4.4).
	this_and_future: bool,
}

/// The entry an instance starts from, and the VTODO end that goes with it: DTSTART, else a
/// VTODO's DUE (an override's too, RFC 4791 section 9.9), else the RECURRENCE-ID, else a VTODO's
/// CREATED or COMPLETED.
fn start_entry(c: &ICalendarComponent) -> Option<(&ICalendarEntry, Option<&ICalendarEntry>)> {
	if let Some(e) = c.property(&ICalendarProperty::Dtstart) {
		return Some((e, None));
	}
	let todo = c.component_type == ICalendarComponentType::VTodo;
	let due = c.property(&ICalendarProperty::Due).filter(|_| todo);
	if let Some(e) = due {
		return Some((e, None));
	}
	if let Some(e) = c.property(&ICalendarProperty::RecurrenceId) {
		return Some((e, None));
	}
	if !todo {
		return None;
	}
	let completed = c.property(&ICalendarProperty::Completed);
	let created = c.property(&ICalendarProperty::Created);
	match (due, completed, created) {
		(Some(d), _, _) => Some((d, None)),
		(_, Some(done), Some(made)) => Some((made, Some(done))),
		(_, Some(e), _) | (_, _, Some(e)) => Some((e, None)),
		_ => None,
	}
}

/// None when calcard would drop the component: no start, or a DURATION it can't read.
fn comp_facts(c: &ICalendarComponent, zones: &Zones) -> Option<CompFacts> {
	let (start_e, todo_end) = start_entry(c)?;
	let Some(ICalendarValue::PartialDateTime(start_v)) = start_e.values.first() else { return None };
	let start_tzid = start_e.tz_id();
	let start = entry_instant(start_e, zones, None)?;
	let has_dtstart = c.property(&ICalendarProperty::Dtstart).is_some();
	// The length: DTEND (or a VTODO's DUE) minus the start, each resolved in its own zone (RFC 5545
	// section 3.8.5.3, RFC 4791 section 9.9), else DURATION, else a whole day for a DATE start and
	// none for a DATE-TIME.
	let end = todo_end.or_else(|| c.property(&ICalendarProperty::Dtend)).or_else(|| {
		c.property(&ICalendarProperty::Due).filter(|_| has_dtstart && c.component_type == ICalendarComponentType::VTodo)
	});
	// The zone a nominal DURATION counts days in: a DATE or UTC start is floating or fixed.
	let start_zone = if start_v.has_zone() || !start_v.has_time() { Zone::UTC } else { zones.get(start_tzid) };
	let duration = if let Some(e) = end {
		Length::Exact(entry_instant(e, zones, start_tzid).map_or(0, |t| (t - start).max(0)))
	} else if let Some(e) = c.property(&ICalendarProperty::Duration) {
		let Some(ICalendarValue::Duration(d)) = e.values.first() else { return None };
		d.to_time_delta()?;
		Length::of(d, &start_zone)
	} else if start_v.has_time() || !has_dtstart {
		Length::Exact(0)
	} else {
		Length::Exact(86400)
	};
	let steps = has_rrule(c).then(|| {
		let zone = if start_v.has_zone() { Zone::UTC } else { zones.get(start_tzid) };
		let wall = match start_v.to_date_time() {
			Some(r) if start_v.has_time() => {
				let off = r.offset.map_or(0, |o| o.local_minus_utc());
				PartialDateTime::from_naive_timestamp(r.date_time.and_utc().timestamp() - i64::from(off))
			}
			_ => {
				let mut d = (**start_v).clone();
				d.tz_hour = None;
				d.tz_minute = None;
				d.tz_minus = false;
				d
			}
		};
		(wall, zone)
	});
	let dated = |name: ICalendarProperty| c.entries.iter().filter(move |e| e.name == name);
	let mut rdates = Vec::new();
	for e in dated(ICalendarProperty::Rdate) {
		let zone = zones.get(e.tz_id().or(start_tzid));
		for v in &e.values {
			match v {
				ICalendarValue::PartialDateTime(d) => rdates.extend(value_instant(d, &zone).map(|s| (s, None))),
				ICalendarValue::Period(ICalendarPeriod::Range { start, end }) => {
					if let (Some(s), Some(e)) = (value_instant(start, &zone), value_instant(end, &zone)) {
						rdates.push((s, Some(e.max(s))));
					}
				}
				ICalendarValue::Period(ICalendarPeriod::Duration { start, duration }) => {
					if let (Some(s), Some(_)) = (value_instant(start, &zone), duration.to_time_delta()) {
						let zone = if start.has_zone() || !start.has_time() { Zone::UTC } else { zone.clone() };
						rdates.push((s, Some(Length::of(duration, &zone).end(s))));
					}
				}
				_ => {}
			}
		}
	}
	let mut exdates = HashSet::new();
	for e in dated(ICalendarProperty::Exdate) {
		let zone = zones.get(e.tz_id().or(start_tzid));
		exdates.extend(e.values.iter().filter_map(|v| match v {
			ICalendarValue::PartialDateTime(d) => value_instant(d, &zone),
			_ => None,
		}));
	}
	Some(CompFacts {
		start,
		duration,
		zone: start_zone,
		steps,
		rdates,
		exdates,
		rid: c.property(&ICalendarProperty::RecurrenceId).and_then(|e| entry_instant(e, zones, start_tzid)),
		recurrent: c.is_recurrent_or_override(),
		is_override: c.property(&ICalendarProperty::RecurrenceId).is_some(),
		this_and_future: c.property(&ICalendarProperty::RecurrenceId).is_some_and(|e| {
			e.params.iter().any(|p| p.name == ICalendarParameterName::Range && p.value == ICalendarParameterValue::Bool(true))
		}),
	})
}

/// Rule steps are generated up to this year. A rule that matches rarely (every leap day) would
/// otherwise cost every period up to `MAX_INSTANCES` instances, thousands of years of them; past
/// the horizon a series is reported incomplete, never silently short.
const HORIZON_YEAR: u16 = 2500;
const HORIZON: PartialDateTime = PartialDateTime {
	year: Some(HORIZON_YEAR),
	month: Some(1),
	day: Some(1),
	hour: Some(0),
	minute: Some(0),
	second: Some(0),
	tz_hour: None,
	tz_minute: None,
	tz_minus: false,
};

/// Steps asked of calcard per call: the budget, one more to tell a rule that ends exactly at it,
/// and room for the steps past a padded UNTIL.
const STEP_LIMIT: usize = 2 * MAX_INSTANCES + 1;

/// The rule calcard follows (the last RRULE).
fn last_rule(c: &ICalendarComponent) -> Option<&ICalendarRecurrenceRule> {
	c.entries.iter().rev().filter(|e| e.name == ICalendarProperty::Rrule).find_map(|e| match e.values.first() {
		Some(ICalendarValue::RecurrenceRule(r)) => Some(&**r),
		_ => None,
	})
}

/// One series' rule steps, resolved, and how far they reach.
struct Series {
	comp: usize,
	steps: Vec<i64>,
	/// The rule ran out within the budget.
	done: bool,
	/// The last step examined.
	reached: i64,
}

/// Every RRULE's steps, from one calcard run over a projection: each series reduced to its start
/// as a floating wall time and its rule, so calcard steps in local time and every step is then
/// resolved here in the series' zone (RFC 5545 section 3.3.5), skipped and repeated times included.
/// A UTC UNTIL (RFC 5545 section 3.3.10 compares instants) is handed to calcard as a wall time a
/// day late when the zone changes offset, so calcard never stops early, and the steps past the
/// exact UNTIL are dropped here. The `MAX_INSTANCES` budget is spent as `expand_dates` would:
/// in component order, one unit per kept step, whether or not an EXDATE or override then removes
/// it. Once it is spent, the remaining series weren't examined.
fn rule_steps(ical: &ICalendar, facts: &[Option<CompFacts>]) -> Vec<Series> {
	struct Plan {
		comp: usize,
		zone: Zone,
		/// The steps are times of day, not dates.
		timed: bool,
		until: Option<i64>,
		/// `HORIZON` ends the rule, and its COUNT if any.
		cut: (bool, Option<u32>),
	}
	let mut plans = Vec::new();
	let mut components = vec![ICalendarComponent {
		component_type: ICalendarComponentType::VCalendar,
		entries: vec![],
		component_ids: vec![],
	}];
	for (i, f) in facts.iter().enumerate() {
		let Some(f) = f else { continue };
		let Some((wall, zone)) = &f.steps else { continue };
		let Some(rule) = last_rule(&ical.components[i]) else { continue };
		let mut rule = rule.clone();
		let open = rule.until.as_ref().is_none_or(|u| u.year.is_none_or(|y| y >= HORIZON_YEAR));
		let mut until = None;
		rule.until = match rule.until.take() {
			_ if open => Some(HORIZON),
			Some(u) if u.has_time() && wall.has_time() => {
				let Some(at) = value_instant(&u, zone) else { continue };
				until = Some(at);
				// The latest wall time a step at or before UNTIL can have.
				let local = (at + i64::from(zone.offsets_before(at).1)).min(HORIZON_SECS);
				Some(PartialDateTime::from_naive_timestamp(local))
			}
			other => other,
		};
		plans.push(Plan { comp: i, zone: zone.clone(), timed: wall.has_time(), until, cut: (open, rule.count) });
		let mut single = single_rule(wall.clone(), rule);
		let event = single.components.pop().expect("one event");
		components.push(event);
	}
	if plans.is_empty() {
		return Vec::new();
	}
	components[0].component_ids = (1..components.len() as u32).collect();
	let projection = ICalendar { components };
	let events = projection.expand_dates(Tz::UTC, STEP_LIMIT).events;
	let capped = events.len() >= STEP_LIMIT;
	let last = events.last().map(|ev| ev.comp_id as usize);
	let mut raw: Vec<Vec<i64>> = vec![Vec::new(); plans.len()];
	for ev in &events {
		let k = ev.comp_id as usize - 1;
		let Some(p) = plans.get(k) else { continue };
		let wall = ev.start.naive_utc();
		let at = if p.timed { p.zone.local_instant(wall) } else { wall.and_utc().timestamp() };
		raw[k].push(at);
	}
	let mut budget = MAX_INSTANCES;
	let mut out = Vec::new();
	for (k, (p, steps)) in plans.iter().zip(raw).enumerate() {
		// calcard stopped inside this series, or before it, at its own limit.
		let stopped = capped && last.is_none_or(|l| k + 1 >= l);
		let total = steps.len();
		// The last step examined, in wall-time order, before UNTIL drops any.
		let raw_last = steps.last().copied();
		let steps: Vec<i64> = steps.into_iter().filter(|&t| p.until.is_none_or(|u| t <= u)).collect();
		// calcard went past UNTIL, so the rule ran out: only when no later wall time can resolve
		// back to UNTIL or before. Inside a forward change a step resolves later than the steps
		// after the change, by up to the offset swing.
		let swing = |at: i64| {
			let (low, high) = p.zone.offsets_before(at);
			i64::from(high - low)
		};
		let past_until = steps.len() < total
			&& match (p.until, raw_last) {
				(Some(u), Some(last)) => last - swing(last) > u,
				_ => true,
			};
		if budget == 0 {
			out.push(Series { comp: p.comp, steps: Vec::new(), done: false, reached: i64::MIN });
			continue;
		}
		let used = steps.len().min(budget);
		// Steps come in wall-time order, and a skipped or repeated local time can resolve before
		// a step already examined: only instants before every unexamined step are covered.
		let mut reached = steps[..used].iter().copied().max().unwrap_or(i64::MIN);
		if let Some(&next) = steps[used..].iter().min() {
			reached = reached.min(next - 1);
		}
		if stopped && !past_until && let Some(last) = raw_last {
			reached = reached.min(last - swing(last) - 1);
		}
		// A rule the horizon ended ran out only if its COUNT did.
		let cut = p.cut.0 && p.cut.1.is_none_or(|c| (steps.len() as u64) < c.into());
		let done = steps.len() <= budget && !cut && (!stopped || past_until);
		budget -= used;
		let mut steps = steps;
		steps.truncate(used);
		out.push(Series { comp: p.comp, steps, done, reached });
	}
	out
}

/// `HORIZON` in Unix seconds.
const HORIZON_SECS: i64 = 16_725_225_600;

/// What expansion examined: per series, whether its rule ran out and the last step reached. An
/// object with more instances than `MAX_INSTANCES` in all (RDATEs aren't charged to the rule
/// budget), or with a zone this server can't follow, is never complete.
struct Coverage {
	series: Vec<(bool, i64)>,
	overflow: bool,
	unsupported: bool,
	/// How far a RANGE=THISANDFUTURE override moves later occurrences back: an occurrence past the
	/// last step reached can land that much before it.
	slack: i64,
	/// A series stopped before any occurrence of its own was kept, so its first one is unknown.
	unstarted: bool,
}

impl Coverage {
	/// True when every series was iterated past `end`, or to its last step.
	fn covers(&self, end: i64) -> bool {
		!self.overflow
			&& !self.unsupported
			&& self.series.iter().all(|&(done, reached)| done || reached >= end.saturating_add(self.slack))
	}
}

/// A RANGE=THISANDFUTURE override: from its RECURRENCE-ID on, each later occurrence moves by the
/// same amount and takes its length and properties (RFC 5545 section 3.8.4.4). The amount is a
/// wall-time difference in the override's zone, so a move from Friday 09:00 to Monday 09:00 stays
/// at 09:00 across an offset change.
struct Range<'a> {
	rid: i64,
	comp: u32,
	/// Wall seconds from the RECURRENCE-ID to the override's start, in `facts.zone`.
	shift: i64,
	facts: &'a CompFacts,
}

impl Range<'_> {
	/// Where the occurrence at `s` moves to.
	fn moved(&self, s: i64) -> i64 {
		let zone = &self.facts.zone;
		if !zone.varies() {
			return s + self.shift;
		}
		let wall = s + i64::from(zone.offset_at(s)) + self.shift;
		DateTime::from_timestamp(wall, 0).map_or(s + self.shift, |t| zone.local_instant(t.naive_utc()))
	}

	/// The most an occurrence can move back: the shift and an offset change.
	fn back(&self) -> i64 {
		-self.shift + self.facts.zone.swing()
	}
}

/// Every instance of every time-bearing component, up to `MAX_INSTANCES`, sorted by start, and the
/// coverage. A master's recurrence set is its rule steps (or DTSTART) and RDATEs, one occurrence per
/// resolved instant, without its EXDATEs (which remove RDATEs too, RFC 5545 section 3.8.5.1) or the
/// occurrences an override replaces (section 3.8.4.4). An occurrence after a THISANDFUTURE
/// override is changed by the latest one before it.
fn instances(ical: &ICalendar) -> (Vec<(u32, Instance)>, Coverage) {
	let zones = Zones::new(ical);
	let facts: Vec<Option<CompFacts>> = ical
		.components
		.iter()
		.map(|c| if c.component_type.has_time_ranges() { comp_facts(c, &zones) } else { None })
		.collect();
	let mut series = rule_steps(ical, &facts);
	let overridden: HashSet<i64> = facts.iter().flatten().filter(|f| f.is_override).filter_map(|f| f.rid).collect();
	let mut ranges: Vec<Range> = facts
		.iter()
		.enumerate()
		.filter_map(|(i, f)| {
			let f = f.as_ref().filter(|f| f.this_and_future)?;
			let rid = f.rid?;
			let c = &ical.components[i];
			let (start_e, _) = start_entry(c)?;
			let rid_e = c.property(&ICalendarProperty::RecurrenceId)?;
			let start_tzid = start_e.tz_id();
			// Wall times as written, before a skipped local time resolves: a move from 01:30 to 02:30
			// is an hour, even on the day 02:30 doesn't exist.
			let wall = |e: &ICalendarEntry, t: i64| match e.values.first() {
				Some(ICalendarValue::PartialDateTime(d)) if !d.has_zone() && e.tz_id().or(start_tzid) == start_tzid => {
					d.to_date_time().map_or(t + i64::from(f.zone.offset_at(t)), |r| r.date_time.and_utc().timestamp())
				}
				_ => t + i64::from(f.zone.offset_at(t)),
			};
			Some(Range { rid, comp: i as u32, shift: wall(start_e, f.start) - wall(rid_e, rid), facts: f })
		})
		.collect();
	ranges.sort_by_key(|r| (r.rid, r.comp));
	let slack = ranges.iter().map(Range::back).max().unwrap_or(0).max(0);
	let mut unstarted = false;
	let mut out = Vec::new();
	for (i, f) in facts.iter().enumerate() {
		let Some(f) = f else { continue };
		let id = i as u32;
		if f.is_override {
			out.push((id, Instance { start: f.start, end: f.duration.end(f.start), rid: Some(f.rid.unwrap_or(f.start)) }));
			continue;
		}
		// Each occurrence's end when an RDATE period gives it, and whether DTSTART or a rule step
		// gives it.
		let mut set: BTreeMap<i64, (Option<i64>, bool)> = BTreeMap::new();
		set.insert(f.start, (None, true));
		let mut done = true;
		if let Some(s) = series.iter_mut().find(|s| s.comp == i) {
			for &t in &s.steps {
				set.entry(t).or_insert((None, true));
			}
			s.steps = Vec::new();
			done = s.done;
		}
		for &(s, e) in &f.rdates {
			let slot = set.entry(s).or_insert((None, false));
			if e.is_some() {
				slot.0 = e;
			}
		}
		// Only DTSTART or a step kept says where an unfinished series starts: its unexamined
		// steps may come before any RDATE.
		let mut started = false;
		for (s, (e, stepped)) in set {
			if f.exdates.contains(&s) || overridden.contains(&s) {
				continue;
			}
			started |= stepped;
			let rid = f.recurrent.then_some(s);
			let latest = ranges.partition_point(|r| r.rid < s);
			match ranges.get(latest.wrapping_sub(1)).filter(|_| f.recurrent) {
				Some(r) => {
					let start = r.moved(s);
					out.push((r.comp, Instance { start, end: r.facts.duration.end(start), rid }));
				}
				None => out.push((id, Instance { start: s, end: e.unwrap_or_else(|| f.duration.end(s)), rid })),
			}
		}
		if !done && !started {
			unstarted = true;
		}
	}
	out.sort_by_key(|(id, i)| (i.start, *id));
	let overflow = out.len() > MAX_INSTANCES;
	out.truncate(MAX_INSTANCES);
	let cov = Coverage {
		series: series.iter().map(|s| (s.done, s.reached)).collect(),
		overflow,
		unsupported: zones.unsupported.get(),
		slack,
		unstarted,
	};
	(out, cov)
}

/// A VTODO with a DUE and no DTSTART, matched by its DUE (RFC 4791 section 9.9).
fn due_only(c: &ICalendarComponent) -> bool {
	c.component_type == ICalendarComponentType::VTodo
		&& c.property(&ICalendarProperty::Dtstart).is_none()
		&& c.property(&ICalendarProperty::Due).is_some()
}

fn has_unbounded_rule(ical: &ICalendar) -> bool {
	ical.components.iter().filter(|c| c.component_type.has_time_ranges()).any(|c| {
		c.entries.iter().any(|e| {
			e.name == ICalendarProperty::Rrule
				&& matches!(e.values.first(), Some(ICalendarValue::RecurrenceRule(r)) if r.until.is_none() && r.count.is_none())
		})
	})
}

pub fn bounds(ics: &str) -> Result<Bounds, String> {
	let ical = parse(ics)?;
	let (list, cov) = instances(&ical);
	// A zone this server can't follow, or a series stopped before its first kept occurrence,
	// leaves the start unknown too: the caller widens its own.
	let start = if cov.unsupported || cov.unstarted { None } else { list.iter().map(|(_, i)| i.start).min() };
	let end = if !cov.covers(i64::MAX) || has_unbounded_rule(&ical) { None } else { list.iter().map(|(_, i)| i.end).max() };
	Ok(Bounds { start, end })
}

fn dt_entry(name: ICalendarProperty, ts: i64, date_only: bool) -> ICalendarEntry {
	let (value, params) = if date_only {
		(
			PartialDateTime::from_date_timestamp(ts),
			vec![ICalendarParameter {
				name: ICalendarParameterName::Value,
				value: ICalendarParameterValue::Value(ICalendarValueType::Date),
			}],
		)
	} else {
		(PartialDateTime::from_utc_timestamp(ts), vec![])
	};
	ICalendarEntry { name, params, values: vec![ICalendarValue::PartialDateTime(Box::new(value))] }
}

/// Instances overlapping `[start, end)` (RFC 4791 section 9.9), and with `expand` the
/// iCalendar text holding one component per instance, in UTC, without VTIMEZONE.
pub fn expand(req: &ExpandRequest) -> Result<Expanded, String> {
	let ical = parse(&req.ics)?;
	let (list, cov) = instances(&ical);
	let complete = cov.covers(req.end);
	let hit = |id: u32, i: &Instance| {
		if i.end > i.start {
			i.start < req.end && i.end > req.start
		} else if due_only(&ical.components[id as usize]) {
			// RFC 4791 section 9.9: (start < DUE) AND (end >= DUE).
			req.start < i.start && req.end >= i.start
		} else {
			i.start >= req.start && i.start < req.end
		}
	};
	let selected: Vec<(u32, Instance)> = list.into_iter().filter(|(id, i)| hit(*id, i)).collect();

	let ics = if req.expand {
		let root = ical.components.first().ok_or("empty calendar")?;
		let mut out = ICalendar { components: vec![ICalendarComponent { component_ids: vec![], ..root.clone() }] };
		for (comp_id, inst) in &selected {
			let comp = &ical.components[*comp_id as usize];
			// A VTODO with only DUE keeps it as its only time, so the expanded instance matches the
			// same ranges (RFC 4791 section 9.9).
			let due_only = due_only(comp);
			let date_only = is_date_only(comp, if due_only { ICalendarProperty::Due } else { ICalendarProperty::Dtstart });
			let mut entries: Vec<ICalendarEntry> = comp
				.entries
				.iter()
				.filter(|e| {
					!matches!(
						e.name,
						ICalendarProperty::Rrule
							| ICalendarProperty::Rdate
							| ICalendarProperty::Exdate
							| ICalendarProperty::Exrule
							| ICalendarProperty::Dtstart
							| ICalendarProperty::Dtend
							| ICalendarProperty::Due
							| ICalendarProperty::Duration
							| ICalendarProperty::RecurrenceId
					)
				})
				.cloned()
				.collect();
			let start_name = if due_only { ICalendarProperty::Due } else { ICalendarProperty::Dtstart };
			entries.push(dt_entry(start_name, inst.start, date_only));
			if inst.end > inst.start && !due_only {
				let name = if comp.component_type == ICalendarComponentType::VTodo {
					ICalendarProperty::Due
				} else {
					ICalendarProperty::Dtend
				};
				entries.push(dt_entry(name, inst.end, date_only));
			}
			// RECURRENCE-ID has its own value type: an override's as written, else the start's
			// (RFC 5545 section 3.8.4.4), which may differ from a DUE-only override's DUE.
			if let Some(rid) = inst.rid {
				let rid_date = if comp.entries.iter().any(|e| e.name == ICalendarProperty::RecurrenceId) {
					is_date_only(comp, ICalendarProperty::RecurrenceId)
				} else {
					date_only
				};
				entries.push(dt_entry(ICalendarProperty::RecurrenceId, rid, rid_date));
			}
			let mut children = Vec::new();
			for child in &comp.component_ids {
				out.components.push(ical.components[*child as usize].clone().without_children());
				children.push(out.components.len() as u32 - 1);
			}
			out.components.push(ICalendarComponent {
				component_type: comp.component_type.clone(),
				entries,
				component_ids: children,
			});
			let id = out.components.len() as u32 - 1;
			out.components[0].component_ids.push(id);
		}
		Some(out.to_string())
	} else {
		None
	};
	Ok(Expanded { instances: selected.into_iter().map(|(_, i)| i).collect(), ics, complete })
}

trait WithoutChildren {
	fn without_children(self) -> Self;
}

impl WithoutChildren for ICalendarComponent {
	fn without_children(mut self) -> Self {
		self.component_ids.clear();
		self
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	const WEEKLY: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//t//EN\r\nBEGIN:VTIMEZONE\r\nTZID:America/Denver\r\nBEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\nTZOFFSETFROM:-0600\r\nTZOFFSETTO:-0700\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:19700308T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nTZOFFSETFROM:-0700\r\nTZOFFSETTO:-0600\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:w1\r\nDTSTAMP:20261201T000000Z\r\nDTSTART;TZID=America/Denver:20261102T090000\r\nDTEND;TZID=America/Denver:20261102T093000\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE;TZID=America/Denver:20261109T090000\r\nSUMMARY:Standup\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nDESCRIPTION:x\r\nEND:VALARM\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:w1\r\nDTSTAMP:20261201T000000Z\r\nRECURRENCE-ID;TZID=America/Denver:20261116T090000\r\nDTSTART;TZID=America/Denver:20261116T100000\r\nDTEND;TZID=America/Denver:20261116T103000\r\nSUMMARY:Standup (moved)\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

	fn coverage_of(ical: &ICalendar) -> Vec<(bool, i64)> {
		instances(ical).1.series
	}

	#[test]
	fn bounds_follow_time_zone_and_count() {
		let b = bounds(WEEKLY).unwrap();
		// 2026-11-02 09:00 MST = 16:00Z
		assert_eq!(b.start, Some(1793635200));
		// Last instance 2026-11-23 09:30 MST = 16:30Z
		assert_eq!(b.end, Some(1793635200 + 21 * 86400 + 1800));
	}

	#[test]
	fn expand_applies_exdate_and_override() {
		let e = expand(&ExpandRequest { ics: WEEKLY.into(), start: 0, end: i64::MAX, expand: true }).unwrap();
		let starts: Vec<i64> = e.instances.iter().map(|i| i.start).collect();
		let base = 1793635200;
		assert_eq!(starts.len(), 3, "{starts:?}");
		assert!(starts.contains(&base));
		assert!(starts.contains(&(base + 14 * 86400 + 3600)), "moved instance");
		let ics = e.ics.unwrap();
		assert!(!ics.contains("RRULE"));
		assert!(!ics.contains("VTIMEZONE"));
		assert!(ics.contains("RECURRENCE-ID:20261116T160000Z"), "{ics}");
		assert!(ics.contains("BEGIN:VALARM"));
	}

	#[test]
	fn many_rdates_expand_in_linear_time() {
		// Review round 5: per-instance RDATE scans made this quadratic.
		let n = 20_000;
		let mut ics = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T090000Z\r\nDURATION:PT1H\r\n");
		for i in 0..n {
			let (y, m, d) = (2027 + i / 336, (i / 28) % 12 + 1, i % 28 + 1);
			ics.push_str(&format!("RDATE:{y}{m:02}{d:02}T090000Z\r\n"));
		}
		ics.push_str("END:VEVENT\r\nEND:VCALENDAR\r\n");
		let t = std::time::Instant::now();
		let e = expand(&ExpandRequest { ics, start: 0, end: i64::MAX, expand: false }).unwrap();
		assert!(!e.instances.is_empty());
		assert!(e.instances.iter().all(|i| i.end - i.start == 3600));
		// Debug build: about 2 s locally and 4 s in CI; the quadratic version took 30 s locally.
		assert!(t.elapsed() < std::time::Duration::from_secs(20), "{:?}", t.elapsed());
	}

	#[test]
	fn caps_subject() {
		let m = format!("From: a@example.com\r\nSubject: {}\r\n\r\nx\r\n", "s".repeat(100_000));
		let p = crate::parse::parse_message(m.as_bytes(), 1024, crate::parse::MAX_PARSED_BYTES).unwrap();
		assert!(p.subject.unwrap().len() <= 2048);
	}

	#[test]
	fn unbounded_series() {
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:d\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20260101\r\nRRULE:FREQ=YEARLY\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
		let b = bounds(ics).unwrap();
		assert_eq!(b.end, None);
		let e = expand(&ExpandRequest { ics: ics.into(), start: 1798761600, end: 1798848000, expand: true }).unwrap();
		assert_eq!(e.instances.len(), 1);
		assert!(e.complete);
		assert!(e.ics.unwrap().contains("DTSTART;VALUE=DATE:20270101"));
	}

	#[test]
	fn reports_a_range_past_the_instance_limit() {
		// Minutely from 2026: 20,000 instances end within 14 days.
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nDURATION:PT30S\r\nRRULE:FREQ=MINUTELY\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
		let early = expand(&ExpandRequest { ics: ics.into(), start: 1767225600, end: 1767225600 + 3600, expand: false }).unwrap();
		assert!(early.complete);
		assert_eq!(early.instances.len(), 60);
		// A year later: past the limit, so incomplete rather than empty.
		let late = expand(&ExpandRequest { ics: ics.into(), start: 1798761600, end: 1798761600 + 3600, expand: false }).unwrap();
		assert!(!late.complete);
	}

	const MINUTELY: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nDURATION:PT30S\r\nRRULE:FREQ=MINUTELY\r\n";

	#[test]
	fn exdates_dont_hide_the_limit() {
		// Excluding the first 10 steps leaves fewer than MAX_INSTANCES events, but the rule still
		// stopped at the limit, so a window past it is incomplete.
		let ex: String = (0..10).map(|m| format!("EXDATE:20260101T00{m:02}00Z\r\n")).collect();
		let ics = format!("{MINUTELY}{ex}END:VEVENT\r\nEND:VCALENDAR\r\n");
		let late = expand(&ExpandRequest { ics, start: 1798761600, end: 1798761600 + 600, expand: false }).unwrap();
		assert!(!late.complete);
	}

	#[test]
	fn a_distant_override_doesnt_fake_coverage() {
		// An override moved a year out makes the latest emitted start look past the window.
		let ics = format!(
			"{MINUTELY}END:VEVENT\r\nBEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20260101T000500Z\r\nDTSTART:20280101T000000Z\r\nDURATION:PT30S\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
		);
		let late = expand(&ExpandRequest { ics, start: 1798761600, end: 1798761600 + 600, expand: false }).unwrap();
		assert!(!late.complete);
	}

	#[test]
	fn an_override_past_the_limit_doesnt_fake_coverage() {
		// The review fixture: the series starts in 2026, an override's RECURRENCE-ID is in 2028,
		// and the query is in 2027.
		let ics = format!(
			"{MINUTELY}END:VEVENT\r\nBEGIN:VEVENT\r\nUID:m\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20280101T000000Z\r\nDTSTART:20280101T010000Z\r\nDURATION:PT30S\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
		);
		let late = expand(&ExpandRequest { ics, start: 1798761600, end: 1798761600 + 600, expand: false }).unwrap();
		assert!(late.instances.is_empty());
		assert!(!late.complete);
	}

	#[test]
	fn steps_keep_the_exact_duration() {
		let tz = WEEKLY.split("BEGIN:VEVENT").next().unwrap();
		let len = |timing: &str| {
			let ics = format!("{tz}BEGIN:VEVENT\r\nUID:d\r\nDTSTAMP:20261201T000000Z\r\n{timing}RRULE:FREQ=DAILY;COUNT=3\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
			let e = expand(&ExpandRequest { ics, start: 0, end: i64::MAX, expand: false }).unwrap();
			e.instances.iter().map(|i| i.end - i.start).collect::<Vec<_>>()
		};
		// 10:00 MST to 18:00Z: one hour.
		assert_eq!(len("DTSTART;TZID=America/Denver:20261210T100000\r\nDTEND:20261210T180000Z\r\n"), vec![3600; 3]);
		// 00:00 MST to 04:00 MDT on the spring change: three hours, for every step.
		assert_eq!(
			len("DTSTART;TZID=America/Denver:20270314T000000\r\nDTEND;TZID=America/Denver:20270314T040000\r\n"),
			vec![10800; 3]
		);
		assert_eq!(len("DTSTART;VALUE=DATE:20261210\r\nDTEND;VALUE=DATE:20261211\r\n"), vec![86400; 3]);
	}

	#[test]
	fn an_rdate_period_keeps_its_length_beside_a_dtend_master() {
		// The review fixture: a one-hour master given by DTEND, plus a two-hour RDATE period.
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:20261210T170000Z\r\nDTEND:20261210T180000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\nRDATE;VALUE=PERIOD:20261220T170000Z/PT2H,20261221T170000Z/20261221T200000Z\r\nRDATE:20261222T170000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
		let e = expand(&ExpandRequest { ics: ics.into(), start: 0, end: i64::MAX, expand: false }).unwrap();
		let len: Vec<(i64, i64)> = e.instances.iter().map(|i| (i.start, i.end - i.start)).collect();
		assert!(len.contains(&(1797786000, 7200)), "{len:?}");
		assert!(len.contains(&(1797786000 + 86400, 10800)), "{len:?}");
		// A plain RDATE inherits the master's hour.
		assert!(len.contains(&(1797786000 + 2 * 86400, 3600)), "{len:?}");
		assert_eq!(len.iter().filter(|(_, d)| *d == 3600).count(), 3);
	}

	#[test]
	fn an_override_replaces_its_rdate_occurrence() {
		let base = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:20261210T170000Z\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=2\r\nRDATE;VALUE=PERIOD:20261220T170000Z/PT2H\r\nEND:VEVENT\r\n";
		let window = |ics: &str| {
			expand(&ExpandRequest { ics: ics.into(), start: 1797786000, end: 1797800400, expand: false }).unwrap().instances
		};
		let plain = format!("{base}END:VCALENDAR\r\n");
		let before = window(&plain);
		assert_eq!(before.len(), 1);
		assert_eq!(before[0].end - before[0].start, 7200);
		let over = format!("{base}BEGIN:VEVENT\r\nUID:r\r\nDTSTAMP:20261201T000000Z\r\nRECURRENCE-ID:20261220T170000Z\r\nDTSTART:20261220T170000Z\r\nDURATION:PT7200S\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
		assert_eq!(window(&over).len(), 1);
	}

	#[test]
	fn rdates_past_the_limit_are_capped_and_incomplete() {
		let dates: Vec<String> = (0..(MAX_INSTANCES + 50))
			.map(|i| format!("202701{:02}T{:02}{:02}00Z", 1 + i / 1440, (i % 1440) / 60, i % 60))
			.collect();
		let ics = format!(
			"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:r\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20270101T000000Z\r\nDURATION:PT1M\r\nRDATE:{}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			dates.join(",")
		);
		let out = expand(&ExpandRequest { ics, start: 0, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(out.instances.len() <= MAX_INSTANCES);
		assert!(!out.complete);
	}

	#[test]
	fn a_finite_series_with_exdates_is_complete() {
		let ex: String = (0..10).map(|m| format!("EXDATE:20260101T00{m:02}00Z\r\n")).collect();
		let ics = format!(
			"{}RRULE:FREQ=MINUTELY;COUNT=100\r\n{ex}END:VEVENT\r\nEND:VCALENDAR\r\n",
			MINUTELY.replace("RRULE:FREQ=MINUTELY\r\n", "")
		);
		let e = expand(&ExpandRequest { ics: ics.clone(), start: 0, end: i64::MAX, expand: false }).unwrap();
		assert!(e.complete);
		assert_eq!(e.instances.len(), 90);
		assert!(bounds(&ics).unwrap().end.is_some());
	}
	fn rule(r: &str) -> String {
		format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:b\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nDURATION:PT1S\r\nRRULE:{r}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
	}

	#[test]
	fn a_cartesian_rule_is_refused_before_expansion() {
		// Review round 8: 366 days x 24 x 60 x 60 steps in one period.
		let n = |max: u32| (0..max).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
		let bomb = rule(&format!("FREQ=YEARLY;BYHOUR={};BYMINUTE={};BYSECOND={}", n(24), n(60), n(60)));
		let t = std::time::Instant::now();
		assert!(bounds(&bomb).is_err());
		assert!(expand(&ExpandRequest { ics: bomb, start: 0, end: i64::MAX, expand: true }).is_err());
		assert!(t.elapsed() < std::time::Duration::from_secs(2), "{:?}", t.elapsed());
		// Each list alone is small enough, and so are ordinary rules.
		assert!(bounds(&rule("FREQ=DAILY;BYHOUR=9,12,15;BYMINUTE=0,30")).is_ok());
		assert!(bounds(&rule("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9,17")).is_ok());
		assert!(bounds(&rule(&format!("FREQ=HOURLY;BYMINUTE={};BYSECOND={}", n(60), n(60)))).is_ok());
		assert!(bounds(&rule(&format!("FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;BYHOUR={};BYMINUTE={}", n(24), n(60)))).is_ok());
		assert!(bounds(&rule(&format!("FREQ=WEEKLY;BYHOUR={};BYMINUTE={};BYSECOND=0,30", n(24), n(60)))).is_err());
	}

	#[test]
	fn a_count_at_the_limit_is_complete() {
		let ics = rule(&format!("FREQ=MINUTELY;COUNT={MAX_INSTANCES}"));
		let b = bounds(&ics).unwrap();
		assert_eq!(b.end, Some(1767225600 + (MAX_INSTANCES as i64 - 1) * 60 + 1));
		let e = expand(&ExpandRequest { ics, start: 1767225600 + 30 * 86400, end: 1767225600 + 31 * 86400, expand: false }).unwrap();
		assert!(e.complete);
		let over = rule(&format!("FREQ=MINUTELY;COUNT={}", MAX_INSTANCES + 1));
		assert_eq!(bounds(&over).unwrap().end, None);
	}

	#[test]
	fn series_after_the_budget_is_spent_are_incomplete() {
		let ics = format!(
			"{}END:VEVENT\r\nBEGIN:VEVENT\r\nUID:n\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nDURATION:PT1S\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
			MINUTELY
		);
		let cov = coverage_of(&parse(&ics).unwrap());
		assert_eq!(cov.len(), 2);
		assert_eq!(cov[1], (false, i64::MIN));
	}

	#[test]
	fn series_coverage_follows_time_zones() {
		// Denver steps (from its VTIMEZONE) resolve to 16:00Z; the last of four is examined.
		assert_eq!(coverage_of(&parse(WEEKLY).unwrap()), vec![(true, 1793635200 + 21 * 86400)]);
	}

	fn event(lines: &str) -> String {
		format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\n{lines}END:VEVENT\r\nEND:VCALENDAR\r\n")
	}

	fn all(ics: &str) -> Vec<(i64, i64)> {
		let e = expand(&ExpandRequest { ics: ics.into(), start: i64::MIN / 2, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(e.complete);
		e.instances.iter().map(|i| (i.start, i.end - i.start)).collect()
	}

	#[test]
	fn a_date_time_start_alone_has_no_length() {
		// Review round 9: calcard ended it at 23:59:59.
		let at = 1796893200;
		let one = event("DTSTART:20261210T090000Z\r\n");
		assert_eq!(bounds(&one).unwrap(), Bounds { start: Some(at), end: Some(at) });
		assert_eq!(all(&one), vec![(at, 0)]);
		let daily = event("DTSTART:20261210T090000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\n");
		assert_eq!(all(&daily), vec![(at, 0), (at + 86400, 0)]);
		assert_eq!(bounds(&daily).unwrap().end, Some(at + 86400));
		// A DATE start alone still lasts a day.
		assert_eq!(all(&event("DTSTART;VALUE=DATE:20261210\r\n")), vec![(1796860800, 86400)]);
	}

	#[test]
	fn a_todo_ends_at_its_due() {
		let todo = |lines: &str| {
			format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\n{lines}END:VTODO\r\nEND:VCALENDAR\r\n")
		};
		// 09:00 Berlin (08:00Z) to 10:00Z: two hours, for every step.
		let ics = todo("DTSTART;TZID=Europe/Berlin:20261207T090000\r\nDUE:20261207T100000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\n");
		assert_eq!(all(&ics), vec![(1796630400, 7200), (1796630400 + 86400, 7200)]);
		assert_eq!(all(&todo("DUE:20261210T090000Z\r\n")), vec![(1796893200, 0)]);
	}

	#[test]
	fn until_is_an_instant() {
		// Berlin 09:00 is 08:00Z, so UNTIL 20261209T080000Z includes Dec 9: three instances.
		let berlin = event("DTSTART;TZID=Europe/Berlin:20261207T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;UNTIL=20261209T080000Z\r\n");
		let starts: Vec<i64> = all(&berlin).iter().map(|i| i.0).collect();
		assert_eq!(starts, vec![1796630400, 1796630400 + 86400, 1796630400 + 2 * 86400]);
		// Tokyo 09:00 is 00:00Z: UNTIL at that instant keeps the first one (calcard dropped the series).
		let tokyo = event("DTSTART;TZID=Asia/Tokyo:20261102T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;UNTIL=20261102T000000Z\r\n");
		assert_eq!(all(&tokyo), vec![(1793577600, 3600)]);
		// Denver 09:00 is 16:00Z: UNTIL Nov 4 10:00Z ends before the Nov 4 instance.
		let denver = event("DTSTART;TZID=America/Denver:20261102T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;UNTIL=20261104T100000Z\r\n");
		let starts: Vec<i64> = all(&denver).iter().map(|i| i.0).collect();
		assert_eq!(starts, vec![1793635200, 1793635200 + 86400]);
		assert_eq!(bounds(&denver).unwrap().end, Some(1793635200 + 86400 + 3600));
	}

	#[test]
	fn skipped_and_repeated_local_times() {
		// RFC 5545 section 3.3.5. New York falls back on 2026-11-01: 01:30 happens twice and the
		// first (EDT, 05:30Z) is meant.
		let fall = 1793424600;
		let one = event("DTSTART;TZID=America/New_York:20261101T013000\r\nDURATION:PT30M\r\n");
		assert_eq!(all(&one), vec![(fall + 86400, 1800)]);
		let daily = event("DTSTART;TZID=America/New_York:20261031T013000\r\nDURATION:PT30M\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEXDATE;TZID=America/New_York:20261101T013000\r\n");
		assert_eq!(all(&daily), vec![(fall, 1800), (fall + 2 * 86400 + 3600, 1800)]);
		let kept = daily.replace("EXDATE;TZID=America/New_York:20261101T013000\r\n", "");
		assert_eq!(all(&kept), vec![(fall, 1800), (fall + 86400, 1800), (fall + 2 * 86400 + 3600, 1800)]);
		// It springs forward on 2027-03-14: 02:30 doesn't exist and moves to 03:30 EDT (07:30Z).
		let spring = 1804923000;
		let gap = event("DTSTART;TZID=America/New_York:20270313T023000\r\nDTEND;TZID=America/New_York:20270313T033000\r\nRRULE:FREQ=DAILY;COUNT=3\r\n");
		assert_eq!(all(&gap), vec![(spring, 3600), (spring + 86400, 3600), (spring + 2 * 86400 - 3600, 3600)]);
		// A start inside the gap: calcard dropped the whole series.
		let inside = event("DTSTART;TZID=America/New_York:20270314T023000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=2\r\n");
		assert_eq!(all(&inside), vec![(spring + 86400, 3600), (spring + 2 * 86400 - 3600, 3600)]);
		let override_ = inside.replace(
			"END:VEVENT\r\nEND:VCALENDAR",
			"END:VEVENT\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;TZID=America/New_York:20270314T023000\r\nDTSTART:20270314T120000Z\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR",
		);
		let e = expand(&ExpandRequest { ics: override_, start: 0, end: i64::MAX / 2, expand: false }).unwrap();
		let got: Vec<(i64, Option<i64>)> = e.instances.iter().map(|i| (i.start, i.rid)).collect();
		assert_eq!(got.len(), 2, "{got:?}");
		assert!(got.contains(&(1805025600, Some(spring + 86400))), "{got:?}");
	}

	#[test]
	fn impossible_and_sparse_rules_are_refused() {
		for r in [
			"FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",
			"FREQ=YEARLY;BYMONTH=4,6;BYMONTHDAY=31,-31",
			"FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=29;BYMINUTE=0",
			"FREQ=MINUTELY;BYYEARDAY=1",
			"FREQ=SECONDLY;BYWEEKNO=1",
			"FREQ=HOURLY;BYDAY=MO",
			"FREQ=MINUTELY;BYSETPOS=1",
		] {
			let t = std::time::Instant::now();
			assert!(bounds(&rule(r)).is_err(), "{r}");
			assert!(t.elapsed() < std::time::Duration::from_secs(1), "{r}");
		}
		for r in ["FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "FREQ=YEARLY;BYMONTH=2,3;BYMONTHDAY=31", "FREQ=DAILY;BYDAY=MO"] {
			assert!(bounds(&rule(r)).is_ok(), "{r}");
		}
		// calcard ignores the ordinal of a WEEKLY BYDAY, so each one counts as seven days.
		let n = |max: u32| (0..max).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
		assert!(bounds(&rule(&format!("FREQ=WEEKLY;BYDAY=1MO;BYHOUR={};BYMINUTE={};BYSECOND=0,30", n(24), n(60)))).is_err());
		assert!(bounds(&rule(&format!("FREQ=WEEKLY;BYDAY=MO;BYHOUR={};BYMINUTE={};BYSECOND=0,30", n(24), n(60)))).is_ok());
	}

	#[test]
	fn rules_per_object_are_capped() {
		let series = |n: usize| {
			let mut ics = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n");
			for i in 0..n {
				ics.push_str(&format!("BEGIN:VEVENT\r\nUID:u{i}\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T000000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\n"));
			}
			ics + "END:VCALENDAR\r\n"
		};
		assert!(bounds(&series(MAX_RULES)).is_ok());
		assert!(bounds(&series(MAX_RULES + 1)).is_err());
	}

	#[test]
	fn rare_rules_stay_cheap() {
		// Every leap day: about 80,000 years of daily periods to reach the instance limit, so the
		// rule stops at the horizon instead. A rule that never matches stops at calcard's guard.
		let n = |max: u32| (0..max).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
		let t = std::time::Instant::now();
		for r in [
			"FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29".to_string(),
			format!("FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;BYHOUR={};BYMINUTE={}", n(24), n(10)),
			"FREQ=YEARLY;BYMONTH=1;BYYEARDAY=200".to_string(),
		] {
			let _ = bounds(&rule(&r));
		}
		// Debug build: about 3 s before the horizon, 0.5 s with it.
		assert!(t.elapsed() < std::time::Duration::from_secs(2), "{:?}", t.elapsed());
	}

	#[test]
	fn the_horizon_ends_rare_rules_openly() {
		let leap = rule("FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29");
		assert_eq!(bounds(&leap).unwrap().end, None);
		// 2028-02-29 is found, and a window past the horizon is incomplete, not empty.
		let near = expand(&ExpandRequest { ics: leap.clone(), start: 1835395200, end: 1835481600, expand: false }).unwrap();
		assert_eq!((near.instances.len(), near.complete), (1, true));
		let far = expand(&ExpandRequest { ics: leap, start: 16725225600, end: 16756761600, expand: false }).unwrap();
		assert!(!far.complete);
		// A COUNT that ends before the horizon is complete.
		assert!(bounds(&rule("FREQ=YEARLY;COUNT=3")).unwrap().end.is_some());
		assert_eq!(bounds(&rule("FREQ=YEARLY;UNTIL=30000101T000000Z")).unwrap().end, None);
	}

	// Review round 10 (agy P1-3): a UTC UNTIL compared as a local time across a DST change.
	#[test]
	fn until_across_dst_is_the_exact_instant() {
		let fall = 1793424600; // 2026-10-31 01:30 EDT
		// a. The first Nov 1 01:30 (EDT, 05:30Z) is before UNTIL 06:00Z.
		let a = event("DTSTART;TZID=America/New_York:20261031T013000\r\nDURATION:PT30M\r\nRRULE:FREQ=DAILY;UNTIL=20261101T060000Z\r\n");
		assert_eq!(all(&a), vec![(fall, 1800), (fall + 86400, 1800)]);
		assert_eq!(bounds(&a).unwrap(), Bounds { start: Some(fall), end: Some(fall + 86400 + 1800) });
		// b. DTSTART itself is the only instance (calcard saw UNTIL before the start).
		let b = event("DTSTART;TZID=America/New_York:20261101T013000\r\nDURATION:PT30M\r\nRRULE:FREQ=DAILY;UNTIL=20261101T060000Z\r\n");
		assert_eq!(all(&b), vec![(fall + 86400, 1800)]);
		assert_eq!(bounds(&b).unwrap(), Bounds { start: Some(fall + 86400), end: Some(fall + 86400 + 1800) });
		// c. Mar 14 02:30 is skipped and moves to 03:30 EDT (07:30Z), past UNTIL 07:00Z.
		let spring = 1804923000;
		let c = event("DTSTART;TZID=America/New_York:20270313T023000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;UNTIL=20270314T070000Z\r\n");
		assert_eq!(all(&c), vec![(spring, 3600)]);
		assert_eq!(bounds(&c).unwrap().end, Some(spring + 3600));
	}

	fn zoned(zone: &str, lines: &str) -> String {
		format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\n{zone}BEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\n{lines}END:VEVENT\r\nEND:VCALENDAR\r\n")
	}

	const PLUS1: &str = "BEGIN:VTIMEZONE\r\nTZID:Custom Plus One\r\nBEGIN:STANDARD\r\nDTSTART:16010101T000000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
	// New York's rules under a name calcard doesn't know, as Outlook writes them.
	const EASTERN: &str = "BEGIN:VTIMEZONE\r\nTZID:Custom Eastern\r\nBEGIN:STANDARD\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nRRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nRRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";

	// Review round 10 (Codex P1-10).
	#[test]
	fn custom_time_zones_resolve() {
		// 11:00 at +0100 is 10:00Z.
		let fixed = zoned(PLUS1, "DTSTART;TZID=Custom Plus One:20261210T110000\r\nDTEND;TZID=Custom Plus One:20261210T120000\r\n");
		assert_eq!(all(&fixed), vec![(1796896800, 3600)]);
		// The same rules as America/New_York give the same instants, across both changes.
		for (zone, tzid) in [(EASTERN, "Custom Eastern"), ("", "America/New_York")] {
			let ics = zoned(zone, &format!("DTSTART;TZID={tzid}:20261031T013000\r\nDURATION:PT30M\r\nRRULE:FREQ=DAILY;COUNT=3\r\n"));
			assert_eq!(all(&ics), vec![(1793424600, 1800), (1793424600 + 86400, 1800), (1793424600 + 2 * 86400 + 3600, 1800)], "{tzid}");
			let ics = zoned(zone, &format!("DTSTART;TZID={tzid}:20270313T023000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=3\r\n"));
			assert_eq!(all(&ics), vec![(1804923000, 3600), (1804923000 + 86400, 3600), (1804923000 + 2 * 86400 - 3600, 3600)], "{tzid}");
			// Summer: 09:00 EDT is 13:00Z.
			let ics = zoned(zone, &format!("DTSTART;TZID={tzid}:20260706T090000\r\nDURATION:PT1H\r\n"));
			assert_eq!(all(&ics), vec![(1783342800, 3600)], "{tzid}");
		}
		// A TZID nothing defines is reported, not read as UTC in silence.
		let unknown = event("DTSTART;TZID=Nowhere/Special:20261210T110000\r\nDURATION:PT1H\r\n");
		let e = expand(&ExpandRequest { ics: unknown.clone(), start: 0, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(!e.complete);
		assert_eq!(bounds(&unknown).unwrap(), Bounds { start: None, end: None });
		// So is a zone whose observances can't be followed.
		let odd = PLUS1.replace("TZID:Custom Plus One", "TZID:Odd").replace("END:STANDARD", "RRULE:FREQ=DAILY\r\nEND:STANDARD");
		let e = expand(&ExpandRequest { ics: zoned(&odd, "DTSTART;TZID=Odd:20261210T110000\r\n"), start: 0, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(!e.complete);
	}

	#[test]
	fn explicit_dates_are_disambiguated_and_deduplicated() {
		let fall = 1793424600;
		// An RDATE at the repeated 01:30 is its first occurrence (EDT); calcard dropped it.
		let rdate = event("DTSTART;TZID=America/New_York:20261030T013000\r\nDURATION:PT30M\r\nRDATE;TZID=America/New_York:20261101T013000\r\n");
		assert_eq!(all(&rdate), vec![(fall - 86400, 1800), (fall + 86400, 1800)]);
		// An RDATE the rule also produces is one occurrence.
		let both = event("DTSTART:20261210T090000Z\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=2\r\nRDATE:20261211T090000Z\r\n");
		assert_eq!(all(&both), vec![(1796893200, 3600), (1796893200 + 86400, 3600)]);
		// The same instant written in another zone, and an EXDATE that names it in UTC.
		let zoned_rdate = event("DTSTART;TZID=Europe/Berlin:20261210T100000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=3\r\nRDATE:20261211T090000Z\r\nEXDATE:20261212T090000Z\r\n");
		assert_eq!(all(&zoned_rdate), vec![(1796893200, 3600), (1796893200 + 86400, 3600)]);
		// An override replaces the occurrence both supply.
		let over = both.replace(
			"END:VEVENT\r\nEND:VCALENDAR",
			"END:VEVENT\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20261211T090000Z\r\nDTSTART:20261211T120000Z\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR",
		);
		let mut got = all(&over);
		got.sort();
		assert_eq!(got, vec![(1796893200, 3600), (1796893200 + 86400 + 3 * 3600, 3600)]);
	}

	// Review round 10 (agy P2-10): ambiguous or skipped local DTEND, DUE and RDATE.
	#[test]
	fn ambiguous_ends_are_kept() {
		let fall = 1793424600;
		// a. A UTC start and a DTEND at the repeated 01:30 (EDT, 05:30Z).
		let a = event("DTSTART:20261101T050000Z\r\nDTEND;TZID=America/New_York:20261101T013000\r\n");
		assert_eq!(all(&a), vec![(fall + 86400 - 1800, 1800)]);
		// b. A VTODO with only an ambiguous DUE.
		let b = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nDUE;TZID=America/New_York:20261101T013000\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
		assert_eq!(all(b), vec![(fall + 86400, 0)]);
		// c. A skipped RDATE moves forward by the gap: 02:30 is 03:30 EDT (07:30Z).
		let c = event("DTSTART:20270310T120000Z\r\nDURATION:PT1H\r\nRDATE;TZID=America/New_York:20270314T023000\r\n");
		assert_eq!(all(&c), vec![(1804680000, 3600), (1805009400, 3600)]);
	}

	// Review round 10 (agy P3-7): a rule step in a rewritten series that equals a UTC RDATE.
	#[test]
	fn a_step_equal_to_a_utc_rdate_is_still_resolved() {
		// DTSTART is skipped (02:30 on Mar 14), so calcard read the steps as UTC wall times; the
		// Mar 15 step read that way, 02:30Z, equals the RDATE and wasn't resolved.
		let ics = event("DTSTART;TZID=America/New_York:20270314T023000\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=2\r\nRDATE:20270315T023000Z\r\n");
		let mut got = all(&ics);
		got.sort();
		// Mar 14 03:30 EDT (07:30Z), Mar 15 02:30 EDT (06:30Z), and the RDATE at 02:30Z.
		assert_eq!(got, vec![(1805009400, 3600), (1805077800, 3600), (1805092200, 3600)]);
	}

	// Review round 10 (agy P1-1): a sub-daily rule whose BYDAY leaves every period empty built
	// 100,000 periods of 3,600 times each (15 s native). The worst rules left, ten to an object
	// (`MAX_RULES`), stay well under a second of CPU in a release build.
	#[test]
	fn worst_rules_stay_cheap() {
		let n = |max: u32| (0..max).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
		let refused = format!("FREQ=HOURLY;INTERVAL=168;BYDAY=TU;BYMINUTE={};BYSECOND={}", n(60), n(60));
		assert!(bounds(&rule(&refused)).is_err());
		let worst = [
			"FREQ=SECONDLY;INTERVAL=86400;BYHOUR=5".to_string(),
			format!("FREQ=HOURLY;INTERVAL=24;BYHOUR=5;BYMINUTE={};BYSECOND={}", n(60), n(60)),
			format!("FREQ=MINUTELY;INTERVAL=1440;BYHOUR=5;BYSECOND={}", n(60)),
			format!("FREQ=DAILY;INTERVAL=7;BYDAY=TU;BYHOUR={};BYMINUTE={}", n(24), n(30)),
			format!("FREQ=MONTHLY;INTERVAL=12;BYMONTH=6;BYHOUR={};BYMINUTE={}", n(24), n(30)),
			"FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO".to_string(),
		];
		for r in &worst {
			let mut ics = String::from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n");
			for i in 0..MAX_RULES {
				ics.push_str(&format!("BEGIN:VEVENT\r\nUID:u{i}\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20261207T000000Z\r\nRRULE:{r}\r\nEND:VEVENT\r\n"));
			}
			ics.push_str("END:VCALENDAR\r\n");
			let t = std::time::Instant::now();
			let _ = bounds(&ics);
			let took = t.elapsed();
			// A debug build is about ten times slower than the release WASM.
			let limit = if cfg!(debug_assertions) { 10 } else { 1 };
			assert!(took < std::time::Duration::from_secs(limit), "{r}: {took:?}");
		}
	}
	// Review round 11 (Codex P1-7): RANGE=THISANDFUTURE changes every later occurrence.
	#[test]
	fn this_and_future_moves_later_occurrences() {
		let nine = 1796893200; // 2026-12-10 09:00Z
		let ics = format!(
			"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20261210T090000Z\r\nDURATION:PT1H\r\nRRULE:FREQ=DAILY;COUNT=4\r\nSUMMARY:Old\r\nEND:VEVENT\r\n{}END:VCALENDAR\r\n",
			"BEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;RANGE=THISANDFUTURE:20261211T090000Z\r\nDTSTART:20261211T110000Z\r\nDURATION:PT2H\r\nSUMMARY:New\r\nEND:VEVENT\r\n"
		);
		let day = 86400;
		assert_eq!(
			all(&ics),
			vec![(nine, 3600), (nine + day + 7200, 7200), (nine + 2 * day + 7200, 7200), (nine + 3 * day + 7200, 7200)]
		);
		let e = expand(&ExpandRequest { ics: ics.clone(), start: nine + 3 * day, end: nine + 4 * day, expand: true }).unwrap();
		assert_eq!(e.instances, vec![Instance { start: nine + 3 * day + 7200, end: nine + 3 * day + 14400, rid: Some(nine + 3 * day) }]);
		assert!(e.ics.unwrap().contains("SUMMARY:New"));
		assert_eq!(bounds(&ics).unwrap().end, Some(nine + 3 * day + 14400));
		// Moved earlier, an occurrence past the last step examined can land in the window, so the
		// window is checked that much further on.
		let early = ics.replace("RRULE:FREQ=DAILY;COUNT=4", "RRULE:FREQ=MINUTELY").replace("DTSTART:20261211T110000Z", "DTSTART:20261211T070000Z");
		let (_, cov) = instances(&parse(&early).unwrap());
		assert_eq!(cov.slack, 7200);
		let reached = cov.series[0].1;
		assert!(cov.covers(reached - 7200) && !cov.covers(reached - 7199));
	}

	// Review round 11 (Codex P2): a single event's EXDATE and override apply too.
	#[test]
	fn a_single_event_takes_exdate_and_override() {
		let ex = event("DTSTART:20261210T090000Z\r\nDURATION:PT1H\r\nEXDATE:20261210T090000Z\r\n");
		assert!(all(&ex).is_empty());
		let over = event("DTSTART:20261210T090000Z\r\nDURATION:PT1H\r\n").replace(
			"END:VEVENT\r\nEND:VCALENDAR",
			"END:VEVENT\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20261210T090000Z\r\nDTSTART:20261210T120000Z\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR",
		);
		assert_eq!(all(&over), vec![(1796893200 + 3 * 3600, 3600)]);
	}

	// Review round 11 (Codex P2): the VTIMEZONE in the object defines its TZID, whatever the name.
	#[test]
	fn an_embedded_zone_beats_its_name() {
		let fixed = "BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0500\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
		// July 12:00 at a fixed -0500 is 17:00Z (New York's EDT would make it 16:00Z).
		let ics = zoned(fixed, "DTSTART;TZID=America/New_York:20260701T120000\r\nDURATION:PT1H\r\n");
		assert_eq!(all(&ics), vec![(1782925200, 3600)]);
	}

	// Review round 11 (Codex P2): a biennial observance keeps its years when its start moves.
	#[test]
	fn an_observance_keeps_its_interval_phase() {
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Every Other Summer\r\nBEGIN:STANDARD\r\nDTSTART:18610101T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:18610601T000000\r\nRRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=6;BYMONTHDAY=1\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0100\r\nEND:DAYLIGHT\r\nBEGIN:STANDARD\r\nDTSTART:18610901T000000\r\nRRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=9;BYMONTHDAY=1\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0000\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
		// 1861 + 2k: 2027 has summer time, 2026 doesn't.
		let at = |date: &str| all(&zoned(zone, &format!("DTSTART;TZID=Every Other Summer:{date}T120000\r\n")))[0].0;
		assert_eq!(at("20260701"), 1782907200);
		assert_eq!(at("20270701"), 1814443200 - 3600);
	}

	// Review round 11 (agy P2-5): an observance's DTSTART that its rule doesn't produce is no onset.
	#[test]
	fn a_mismatched_observance_start_is_no_onset() {
		// DAYLIGHT listed first, both starting 2026-01-01: February is still standard time.
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Custom Eastern\r\nBEGIN:DAYLIGHT\r\nDTSTART:20260101T000000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nRRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3\r\nEND:DAYLIGHT\r\nBEGIN:STANDARD\r\nDTSTART:20260101T000000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nRRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
		let feb = zoned(zone, "DTSTART;TZID=Custom Eastern:20260201T090000\r\n");
		assert_eq!(all(&feb), vec![(1769954400, 0)]);
		let jul = zoned(zone, "DTSTART;TZID=Custom Eastern:20260706T090000\r\n");
		assert_eq!(all(&jul), vec![(1783342800, 0)]);
	}

	// Review round 11 (agy P1-2): observance rules are capped and the costly parts refused.
	#[test]
	fn observance_rules_stay_cheap() {
		let obs = "BEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\nRRULE:FREQ=YEARLY;BYMONTH=1;BYYEARDAY=200\r\nEND:STANDARD\r\n".repeat(MAX_OBSERVANCES);
		let mut zones = String::new();
		let mut lines = String::new();
		for z in 0..2 {
			zones.push_str(&format!("BEGIN:VTIMEZONE\r\nTZID:Z{z}\r\n{obs}END:VTIMEZONE\r\n"));
			lines.push_str(&format!("RDATE;TZID=Z{z}:20261210T090000\r\n"));
		}
		let ics = zoned(&zones, &format!("DTSTART:20261210T090000Z\r\n{lines}"));
		let t = std::time::Instant::now();
		let e = expand(&ExpandRequest { ics, start: 0, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(!e.complete);
		assert!(t.elapsed() < std::time::Duration::from_secs(1), "{:?}", t.elapsed());
		// Followable rules, but more than MAX_ZONE_RULES of them: the zone past the cap is unsupported.
		let rules = |n: usize| {
			(0..n).map(|m| format!("BEGIN:STANDARD\r\nDTSTART:19700{}01T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\nRRULE:FREQ=YEARLY;BYMONTH={};BYMONTHDAY=1;UNTIL=19800101T000000Z\r\nEND:STANDARD\r\n", m % 9 + 1, m % 9 + 1)).collect::<String>()
		};
		let two = format!("BEGIN:VTIMEZONE\r\nTZID:A\r\n{}END:VTIMEZONE\r\nBEGIN:VTIMEZONE\r\nTZID:B\r\n{}END:VTIMEZONE\r\n", rules(MAX_ZONE_RULES), rules(1));
		let a = zoned(&two, "DTSTART;TZID=A:20261210T090000\r\n");
		assert!(expand(&ExpandRequest { ics: a, start: 0, end: i64::MAX / 2, expand: false }).unwrap().complete);
		let b = zoned(&two, "DTSTART;TZID=A:20261210T090000\r\nRDATE;TZID=B:20261211T090000\r\n");
		assert!(!expand(&ExpandRequest { ics: b, start: 0, end: i64::MAX / 2, expand: false }).unwrap().complete);
		for part in ["BYWEEKNO=1", "BYSETPOS=1;BYDAY=SU", "BYHOUR=1,2"] {
			let odd = EASTERN.replace("BYDAY=2SU;BYMONTH=3", &format!("BYDAY=2SU;BYMONTH=3;{part}"));
			let e = expand(&ExpandRequest { ics: zoned(&odd, "DTSTART;TZID=Custom Eastern:20261210T090000\r\n"), start: 0, end: i64::MAX / 2, expand: false }).unwrap();
			assert!(!e.complete, "{part}");
		}
	}

	// Review round 11 (Codex P2): DURATION days are nominal, in local time.
	#[test]
	fn duration_days_are_local_days() {
		// New York springs forward on 2027-03-14: P1D from Mar 13 12:00 EST ends Mar 14 12:00 EDT.
		let start = 1804957200; // 2027-03-13 17:00Z
		let day = event("DTSTART;TZID=America/New_York:20270313T120000\r\nDURATION:P1D\r\n");
		assert_eq!(all(&day), vec![(start, 23 * 3600)]);
		let hours = event("DTSTART;TZID=America/New_York:20270313T120000\r\nDURATION:PT24H\r\n");
		assert_eq!(all(&hours), vec![(start, 24 * 3600)]);
		let daily = event("DTSTART;TZID=America/New_York:20270312T120000\r\nDURATION:P1DT1H\r\nRRULE:FREQ=DAILY;COUNT=3\r\n");
		let lens: Vec<i64> = all(&daily).iter().map(|i| i.1).collect();
		assert_eq!(lens, vec![25 * 3600, 24 * 3600, 25 * 3600]);
	}

	// Review round 11 (agy P2-6a): a series the budget never reached leaves the start unknown.
	#[test]
	fn an_unreached_series_leaves_the_start_open() {
		let ics = format!(
			"{MINUTELY}END:VEVENT\r\nBEGIN:VEVENT\r\nUID:n\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20200101T000000Z\r\nDURATION:PT1S\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEXDATE:20200101T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
		);
		assert_eq!(bounds(&ics).unwrap().start, None);
		// Not excluded, its DTSTART is the earliest occurrence there can be.
		let kept = ics.replace("EXDATE:20200101T000000Z\r\n", "");
		assert_eq!(bounds(&kept).unwrap().start, Some(1577836800));
	}

	// Review round 11 (agy P2-6b): a SECONDLY rule with UNTIL doesn't step a day past it.
	#[test]
	fn until_pads_by_the_zone_not_a_day() {
		// A sibling after it: calcard stopped inside the padding before reaching it.
		let ics = event("DTSTART;TZID=America/New_York:20261210T090000\r\nRRULE:FREQ=SECONDLY;UNTIL=20261210T141000Z\r\n").replace(
			"END:VEVENT\r\nEND:VCALENDAR",
			"END:VEVENT\r\nBEGIN:VEVENT\r\nUID:n\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20261201T000000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\nEND:VCALENDAR",
		);
		let b = bounds(&ics).unwrap();
		assert_eq!(b.end, Some(1796911200 + 600));
	}

	// Review round 11 (agy P3-7): the step cap inside Lord Howe's half-hour spring gap. Steps in
	// the gap resolve past later steps, so a window is complete only with what it holds.
	#[test]
	fn a_cap_inside_a_gap_is_not_complete_early() {
		use chrono::NaiveDate;
		let gap = NaiveDate::from_ymd_opt(2026, 10, 4).unwrap().and_hms_opt(2, 15, 0).unwrap();
		let start = gap - TimeDelta::minutes(7 * (MAX_INSTANCES as i64 - 1));
		let ics = event(&format!(
			"DTSTART;TZID=Australia/Lord_Howe:{}\r\nRRULE:FREQ=MINUTELY;INTERVAL=7\r\n",
			start.format("%Y%m%dT%H%M%S")
		));
		// Walls before 02:00 are +10:30, the gap is read at +10:30, later walls are +11.
		let change = NaiveDate::from_ymd_opt(2026, 10, 4).unwrap().and_hms_opt(2, 0, 0).unwrap();
		let after = change + TimeDelta::minutes(30);
		let expected: Vec<i64> = (0..MAX_INSTANCES as i64 + 100)
			.map(|k| start + TimeDelta::minutes(7 * k))
			.map(|w| w.and_utc().timestamp() - if w < after { 37800 } else { 39600 })
			.collect();
		let utc = change.and_utc().timestamp() - 37800;
		for m in 0..60 {
			let from = utc + m * 60;
			let e = expand(&ExpandRequest { ics: ics.clone(), start: from, end: from + 60, expand: false }).unwrap();
			if e.complete {
				let want = expected.iter().filter(|&&t| t >= from && t < from + 60).count();
				assert_eq!(e.instances.len(), want, "window at {m} min");
			}
		}
	}


	fn with_zone(zone: &str, lines: &str) -> String {
		format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\n{zone}BEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\n{lines}END:VEVENT\r\nEND:VCALENDAR\r\n")
	}

	fn wall(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> NaiveDateTime {
		chrono::NaiveDate::from_ymd_opt(y, mo, d).unwrap().and_hms_opt(h, mi, s).unwrap()
	}

	// Review round 12 (agy P1-3): the fast-forward past 1900 overflowed u16 with a large INTERVAL.
	#[test]
	fn an_observance_rule_past_the_horizon_yields_no_onset() {
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Custom/Old\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:18980301T020000\r\nRRULE:FREQ=YEARLY;INTERVAL=65535;BYMONTH=3;BYMONTHDAY=1\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";
		let ics = with_zone(zone, "DTSTART;TZID=Custom/Old:20260701T120000\r\n");
		let noon = wall(2026, 7, 1, 12, 0, 0).and_utc().timestamp();
		assert_eq!(all(&ics), vec![(noon - 3600, 0)]);
		// Review round 13 (Codex P3 cal.rs:407): the 1898 change to +02:00 holds until 1970.
		let ics = with_zone(zone, "DTSTART;TZID=Custom/Old:19500701T120000\r\n");
		let noon = wall(1950, 7, 1, 12, 0, 0).and_utc().timestamp();
		assert_eq!(all(&ics), vec![(noon - 7200, 0)]);
	}

	// Review round 12 (Codex P2 cal.rs:499): a VTIMEZONE this server can't follow isn't replaced
	// by the zone its name suggests as if it were exact.
	#[test]
	fn an_unfollowed_definition_is_not_complete_under_a_known_name() {
		let zone = "BEGIN:VTIMEZONE\r\nTZID:America/New_York\r\nBEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=SU;BYSETPOS=1\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:19700308T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";
		let ics = with_zone(zone, "DTSTART;TZID=America/New_York:20260701T120000\r\nDURATION:PT1H\r\n");
		let e = expand(&ExpandRequest { ics: ics.clone(), start: i64::MIN / 2, end: i64::MAX / 2, expand: false }).unwrap();
		assert!(!e.complete);
		assert_eq!(e.instances.len(), 1, "still read by the name");
		assert_eq!(bounds(&ics).unwrap(), Bounds { start: None, end: None });
	}

	// Review round 12 (agy P1-4): calcard stopped inside a forward change whose steps resolve past
	// UNTIL, but the steps after the change resolve before it again.
	#[test]
	fn until_inside_a_gap_doesnt_end_the_rule() {
		// -23:00 until 2026-03-10 00:00 local, then +23:00: 46 hours of walls don't exist.
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Custom/Leap\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:-2300\r\nTZOFFSETTO:-2300\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:20260310T000000\r\nTZOFFSETFROM:-2300\r\nTZOFFSETTO:+2300\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";
		let gap = wall(2026, 3, 10, 0, 0, 0);
		let change = gap.and_utc().timestamp() + 23 * 3600;
		let until = change + 600;
		// 17,000 steps before the gap, so calcard's step limit falls inside it.
		let start = gap - TimeDelta::seconds(17_000 * 7);
		let ics = with_zone(
			zone,
			&format!(
				"DTSTART;TZID=Custom/Leap:{}\r\nRRULE:FREQ=SECONDLY;INTERVAL=7;UNTIL={}\r\n",
				start.format("%Y%m%dT%H%M%S"),
				DateTime::from_timestamp(until, 0).unwrap().format("%Y%m%dT%H%M%SZ")
			),
		);
		// Walls after the gap resolve to the change again, on other seconds.
		let after = gap + TimeDelta::hours(46);
		let first_after = (0..7).map(|k| after + TimeDelta::seconds(k)).find(|w| (*w - start).num_seconds() % 7 == 0).unwrap();
		let missed = first_after.and_utc().timestamp() - 23 * 3600;
		assert!(missed <= until);
		let e = expand(&ExpandRequest { ics: ics.clone(), start: change, end: until + 1, expand: false }).unwrap();
		assert!(!e.complete || e.instances.iter().any(|i| i.start == missed));
		assert_eq!(bounds(&ics).unwrap().end, None);
		// Well before the change, expansion is still complete.
		let s0 = start.and_utc().timestamp() + 23 * 3600;
		let e = expand(&ExpandRequest { ics, start: s0, end: s0 + 70, expand: false }).unwrap();
		assert!(e.complete);
		assert_eq!(e.instances.len(), 10);
	}

	// Review round 12 (agy P2-9): a THISANDFUTURE move is a wall-time move in the override's zone.
	#[test]
	fn this_and_future_keeps_the_wall_time_across_dst() {
		let ics = format!(
			"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;TZID=America/New_York:20260227T090000\r\nDURATION:PT1H\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEND:VEVENT\r\n{}END:VCALENDAR\r\n",
			"BEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;RANGE=THISANDFUTURE;TZID=America/New_York:20260306T090000\r\nDTSTART;TZID=America/New_York:20260309T090000\r\nDURATION:PT1H\r\nEND:VEVENT\r\n"
		);
		let utc = |d, h| wall(2026, 3, d, h, 0, 0).and_utc().timestamp();
		// Friday 09:00 EST, then Mondays 09:00 EDT.
		let feb27 = wall(2026, 2, 27, 14, 0, 0).and_utc().timestamp();
		assert_eq!(all(&ics), vec![(feb27, 3600), (utc(9, 13), 3600), (utc(16, 13), 3600), (utc(23, 13), 3600)]);
		// Moved back two hours in a zone whose offset changes: checked that much and a swing further.
		let early = ics.replace("RRULE:FREQ=WEEKLY;COUNT=4", "RRULE:FREQ=WEEKLY").replace("20260309T090000", "20260306T070000");
		let (_, cov) = instances(&parse(&early).unwrap());
		assert_eq!(cov.slack, 7200 + 26 * 3600);
	}

	// Review round 12 (agy P2-10, Codex P2 cal.rs:927): an RDATE doesn't give the start of a
	// series whose first kept step wasn't reached.
	#[test]
	fn an_rdate_alone_leaves_an_unfinished_series_open() {
		let t0 = wall(2026, 1, 1, 0, 0, 0);
		let mut lines = String::from("DTSTART:20260101T000000Z\r\nRRULE:FREQ=MINUTELY\r\n");
		for k in 0..MAX_INSTANCES as i64 {
			lines.push_str(&format!("EXDATE:{}\r\n", (t0 + TimeDelta::minutes(k)).format("%Y%m%dT%H%M%SZ")));
		}
		let rdate = t0 + TimeDelta::minutes(MAX_INSTANCES as i64 + 5);
		lines.push_str(&format!("RDATE:{}\r\n", rdate.format("%Y%m%dT%H%M%SZ")));
		assert_eq!(bounds(&event(&lines)).unwrap().start, None);
		// A kept step does give it.
		let kept = lines.replacen("EXDATE:20260101T000000Z\r\n", "", 1);
		assert_eq!(bounds(&event(&kept)).unwrap().start, Some(t0.and_utc().timestamp()));
	}

	// Review round 12 (agy P2-12): a VTODO override without DTSTART is bounded by its DUE.
	#[test]
	fn a_todo_override_starts_at_its_due() {
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20261201T090000Z\r\nDUE:20261201T100000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEND:VTODO\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20261202T090000Z\r\nDUE:20261220T120000Z\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
		let due = wall(2026, 12, 20, 12, 0, 0).and_utc().timestamp();
		assert_eq!(bounds(ics).unwrap().end, Some(due));
		let e = expand(&ExpandRequest { ics: ics.into(), start: due - 3600, end: due, expand: false }).unwrap();
		assert_eq!(e.instances, vec![Instance { start: due, end: due, rid: Some(wall(2026, 12, 2, 9, 0, 0).and_utc().timestamp()) }]);
	}

	// Review round 12 (Codex P2 handler.ts:1653): a VTODO with only DUE matches a range by
	// (start < DUE) AND (end >= DUE) (RFC 4791 section 9.9).
	#[test]
	fn a_due_only_todo_matches_ranges_ending_at_its_due() {
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nDUE:20261201T120000Z\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
		let noon = wall(2026, 12, 1, 12, 0, 0).and_utc().timestamp();
		let hits = |start: i64| expand(&ExpandRequest { ics: ics.into(), start, end: start + 3600, expand: false }).unwrap().instances.len();
		assert_eq!(hits(noon - 3600), 1);
		assert_eq!(hits(noon), 0);
	}

	// Review round 13 (Codex P2 cal.rs:1105): expanding a DUE-only VTODO keeps DUE and its value
	// type, so the expanded task matches the same range.
	#[test]
	fn expanding_a_due_only_todo_keeps_its_due() {
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nDUE:20261201T120000Z\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
		let noon = wall(2026, 12, 1, 12, 0, 0).and_utc().timestamp();
		let out = expand(&ExpandRequest { ics: ics.into(), start: noon - 3600, end: noon, expand: true }).unwrap().ics.unwrap();
		assert!(out.contains("DUE:20261201T120000Z"), "{out}");
		assert!(!out.contains("DTSTART"), "{out}");
		let again = expand(&ExpandRequest { ics: out, start: noon - 3600, end: noon, expand: false }).unwrap();
		assert_eq!(again.instances.len(), 1);
		let dated = ics.replace("DUE:20261201T120000Z", "DUE;VALUE=DATE:20261201");
		let out = expand(&ExpandRequest { ics: dated, start: noon - 86400, end: noon, expand: true }).unwrap().ics.unwrap();
		assert!(out.contains("DUE;VALUE=DATE:20261201"), "{out}");
		assert!(!out.contains("DTSTART"), "{out}");
	}

	// Review round 13 (Codex P2 cal.rs:953): a THISANDFUTURE move is measured between the wall
	// times as written, so moving 01:30 to a skipped 02:30 is an hour, not two.
	#[test]
	fn this_and_future_into_a_gap_moves_by_the_written_wall_time() {
		let ics = format!(
			"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;TZID=America/New_York:20260301T013000\r\nDURATION:PT1H\r\nRRULE:FREQ=WEEKLY;COUNT=3\r\nEND:VEVENT\r\n{}END:VCALENDAR\r\n",
			"BEGIN:VEVENT\r\nUID:e\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID;RANGE=THISANDFUTURE;TZID=America/New_York:20260308T013000\r\nDTSTART;TZID=America/New_York:20260308T023000\r\nDURATION:PT1H\r\nEND:VEVENT\r\n"
		);
		let utc = |d, h, m| wall(2026, 3, d, h, m, 0).and_utc().timestamp();
		// 01:30 EST, then the skipped 02:30 read as 03:30 EDT, then 02:30 EDT.
		assert_eq!(all(&ics), vec![(utc(1, 6, 30), 3600), (utc(8, 7, 30), 3600), (utc(15, 6, 30), 3600)]);
	}

	// Review round 14 (Codex P2 cal.rs:1123): an expanded override keeps its RECURRENCE-ID's
	// value type when its DUE is a DATE.
	#[test]
	fn expanding_keeps_the_recurrence_id_value_type() {
		let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nDUE:20261201T090000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\nEND:VTODO\r\nBEGIN:VTODO\r\nUID:t\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20261202T090000Z\r\nDUE;VALUE=DATE:20261210\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
		let out = expand(&ExpandRequest { ics: ics.into(), start: 0, end: i64::MAX / 2, expand: true }).unwrap().ics.unwrap();
		assert!(out.contains("RECURRENCE-ID:20261202T090000Z"), "{out}");
		assert!(out.contains("DUE;VALUE=DATE:20261210"), "{out}");
		assert!(!out.contains("RECURRENCE-ID;VALUE=DATE"), "{out}");
	}

	// Review round 14 (Codex P3 cal.rs:408): an observance rule that ended before 1900 still
	// gives its last change.
	#[test]
	fn an_observance_rule_that_ended_keeps_its_last_change() {
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Custom/Ended\r\nBEGIN:STANDARD\r\nDTSTART:17000101T000000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0200\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:18000301T000000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=1;UNTIL=18600301T000000Z\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";
		let ics = with_zone(zone, "DTSTART;TZID=Custom/Ended:20260701T120000\r\n");
		let noon = wall(2026, 7, 1, 12, 0, 0).and_utc().timestamp();
		assert_eq!(all(&ics), vec![(noon - 3600, 0)]);
		// A rule falling before DTSTART's month and day in its last year in phase.
		let early = zone.replace("DTSTART:18000301T000000", "DTSTART:18001101T000000").replace("UNTIL=18600301T000000Z", "UNTIL=18990601T000000Z");
		let ics = with_zone(&early, "DTSTART;TZID=Custom/Ended:20260701T120000\r\n");
		assert_eq!(all(&ics), vec![(noon - 3600, 0)]);
	}

	// Review round 15 (Codex P3 cal.rs:413): a sparse observance rule that ended keeps its last
	// change, from a year before the last one in phase.
	#[test]
	fn a_sparse_observance_rule_that_ended_keeps_its_last_change() {
		// March 1 was a Monday in 1858, and not in 1859 or 1860.
		let zone = "BEGIN:VTIMEZONE\r\nTZID:Custom/Sparse\r\nBEGIN:STANDARD\r\nDTSTART:17000101T000000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0200\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:18000301T000000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=1;BYDAY=MO;UNTIL=18600301T000000Z\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n";
		let ics = with_zone(zone, "DTSTART;TZID=Custom/Sparse:20260701T120000\r\n");
		let noon = wall(2026, 7, 1, 12, 0, 0).and_utc().timestamp();
		assert_eq!(all(&ics), vec![(noon - 3600, 0)]);
		// One that never matches changes nothing.
		let never = zone.replace("BYMONTHDAY=1;BYDAY=MO", "BYMONTHDAY=8;BYDAY=1MO");
		let ics = with_zone(&never, "DTSTART;TZID=Custom/Sparse:20260701T120000\r\n");
		assert_eq!(all(&ics), vec![(noon - 7200, 0)]);
	}
}
