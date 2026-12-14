// SPDX-License-Identifier: AGPL-3.0-only
// Original synthetic scenarios for attention ranking. These are neither inbox
// fixtures nor sender rules. Avoid learning a spurious association between a
// specific synthetic address and one decision by varying all examples together.
export function attentionExamples() {
	const personal = [
		["Re: next week", "Could you send me a time that works?"],
		["Re: Review", "Would you mind checking the attached draft before we meet?"],
		["Re: Dinner", "How about Thursday?"],
		["Re: The new plan", "Can you give me your thoughts on the latest changes?"],
		["Re: Introduction", "Good to meet you. I would like to discuss the project."],
		["Re: Lunch", "I am available tomorrow if you are."],
		["Re: Pickup tomorrow", "I can make it there by four. Let me know if that works."],
		["Re: Your request", "Hi, I can do that. What do you need from me?"],
		["Can you help?", "Do you have a minute to call me today?"],
		["Meeting notes", "Please review the proposal before our next call."],
		["Your availability", "Hello, when can we meet?"],
		["About the appointment", "I need to reschedule our meeting tomorrow."],
	];
	const routine = [
		["Re: Tracking update", "Your latest package was delivered."],
		["Re: Your order", "Thank you for your purchase."],
		["Your daily summary", "Here are the latest updates."],
		["A few highlights", "Read more in your weekly digest."],
		["Ready to upgrade?", "Shop now for a limited time discount."],
		["Want more business?", "We provide sales leads and outreach services."],
		["Quick question", "Would you be interested in our SEO consulting package?"],
		["New arrivals", "Click to view all of our special offers."],
		["Payment received", "Save a copy of your receipt."],
		["Re: Ticket update", "Your support request is now closed."],
		["Project resources", "For reference, here is a copy of the meeting schedule."],
		["Thanks", "All set. No need to respond."],
	];
	return ["casey@river.example", "j.patel@field.example", "marin@post.shore.example"].flatMap(
		(from) => [
			...personal.map(([subject, body]) => ({ from, subject, body, expected: "important" })),
			...routine.map(([subject, body]) => ({ from, subject, body, expected: "other" })),
		],
	);
}
