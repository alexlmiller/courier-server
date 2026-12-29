# Courier server requirements

Let people run mail, calendars and contacts in their own Cloudflare account and use webmail or native clients. Keep installation separate from the decision to route real mail.

- A new installation grants no mailbox access. Account owners control who may use shared inboxes and what agents may do.
- Members can work on shared mail and drafts while keeping read status and stars personal. A member must never gain access to another member’s private inbox through a share.
- Preserve accepted messages through interruptions. Treat an uncertain send as unresolved and prevent accidental duplicate delivery.
