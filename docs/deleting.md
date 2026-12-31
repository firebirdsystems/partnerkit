# Deleting someone's details

The admin has no delete button, because the ledger has to keep adding up. When
someone asks for their details to be deleted, find their id in the address of
their admin page (`/admin/partners/12`), put it in place of `12` below, and save
the statements as `delete.sql`. Then run:

```sh
npx wrangler d1 execute partner-program --remote --file delete.sql
```

It can't be undone, except by
[restoring the whole database](https://developers.cloudflare.com/d1/reference/time-travel/)
to an earlier time. Cloudflare keeps those earlier copies for up to 30 days. Your
mailbox also has the application email.

## An application you haven't approved

Everything about it goes. A partner you have ever approved is left alone.

```sql
DELETE FROM agreements WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE approved_at IS NULL AND status <> 'active');
DELETE FROM partner_rates WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE approved_at IS NULL AND status <> 'active');
DELETE FROM partner_amounts WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE approved_at IS NULL AND status <> 'active');
DELETE FROM partners WHERE id = 12 AND approved_at IS NULL AND status <> 'active';
```

## A former partner

1. Disable them in the admin. That ends their sessions, links and feed tokens, and
   lets you pay a balance under the minimum.
2. Wait until none of their commissions is held, and pay what you owe them. After
   the statements below, there is no address to pay.
3. If they are in a PayPal file that is still open, finish or forget it on the
   Payouts page.
4. Run the statements.

They remove their name, addresses, your notes, and the names of their campaigns
and feed tokens. The sales, payouts and codes stay for your accounts, and so does
the record of the terms they accepted, with the email they used then.

```sql
UPDATE codes SET campaign = 'deleted-' || rowid WHERE campaign IS NOT NULL AND partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE status = 'disabled');
UPDATE notice_recipients SET email = NULL WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE status = 'disabled');
UPDATE paypal_file_rows SET paypal_email = '' WHERE payout_id IS NOT NULL AND partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE status = 'disabled');
DELETE FROM payout_emails WHERE payout_id IN (SELECT po.id FROM payouts po JOIN partners p ON p.id = po.partner_id WHERE p.id = 12 AND p.status = 'disabled');
DELETE FROM feed_tokens WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE status = 'disabled');
DELETE FROM login_links WHERE partner_id = 12 AND partner_id IN (SELECT id FROM partners WHERE status = 'disabled');
UPDATE partners SET name = 'Deleted partner', email = 'deleted-' || id || '@deleted.invalid', paypal_email = NULL, paypal_previous_email = NULL, paypal_changed_at = NULL, notes = NULL, requested_code = NULL WHERE id = 12 AND status = 'disabled';
```
