# Security

This software records who is owed money and holds partners' names, email
addresses and payout addresses, so reports are welcome and taken seriously.

## Reporting a problem

Please report it privately: on this repository's **Security** tab, choose
**Report a vulnerability**. Don't open a public issue for it.

Say what you found, how to reproduce it, and which version you run
(`software.version` in `/.well-known/partner-program.json`). You should have
a first answer within a week. Fixes go out as a new release with a note that
says who needs to upgrade; you are credited unless you ask not to be.

## Which versions get fixes

The latest release. Before 1.0, older releases are not patched.

## What counts

- Reading or changing another partner's data, or anything in admin, without
  being let in
- Getting a commission recorded, changed or paid that Stripe's events don't
  support, including by forging or replaying a webhook
- Signing in as a partner without their emailed link, or keeping access
  after it is revoked
- Learning a customer's identity through the portal or the feed
- A site named in `connect` reading a partner who hasn't approved it, reading
  more than that partner's summary, or learning from its answers who is a
  partner
- A site not named in `connect` getting an approval email sent
- Learning sales figures from the public description or status endpoints,
  beyond what `spec/README.md` says they show

## What is the operator's to look after

Each company runs its own copy on its own Cloudflare and Stripe accounts.
Their Access policy, their secrets and who they approve as a partner are
theirs. So is which sites they name in `connect`: a named site, or anyone
holding its signing key, can send each partner a few approval emails a day
and read the partners who approve. A weakness in one company's setup is that company's to hear about,
not a flaw in this software, unless the documented setup leads to it.
