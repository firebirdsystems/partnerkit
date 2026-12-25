#!/usr/bin/env python3
"""
Captures real Stripe events into tests/fixtures/stripe/, for tests/stripe-fixtures.test.ts.

Runs against the account the Stripe CLI is signed in to, which must be a
sandbox or test mode. It creates a customer, a subscription, payments, a
refund, a dispute and a failed refund, then saves the events Stripe sent for
them, unchanged, at the account's API version. Rerun it when the webhook
endpoints' API version changes; the tests then show whether the handlers
still read the new shapes.

    stripe login                   # once, choosing the sandbox
    python3 scripts/capture-stripe-fixtures.py
    python3 scripts/capture-stripe-fixtures.py --free    # only the two sales for nothing, below
    python3 scripts/capture-stripe-fixtures.py --changes # only the invoices between renewals, below

With --free it saves the events of a subscription that starts with a free
trial and of a one-time checkout with 100% off: what a test referral that
costs nothing rests on. The checkout has to be finished by hand, on a page it
prints the address of.

With --changes it saves the invoices a subscription gets between renewals (an
added seat, a one-off item, a change of plan) and the first paid invoice of a
free trial ended early.

Fixtures contain only Stripe test data (family@example.com, test cards). URLs
that carry tokens (hosted invoices, receipts) are blanked.
"""

import json
import subprocess
import sys
import time
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "stripe"


def stripe(*args: str) -> dict:
    res = subprocess.run(["stripe", *args], capture_output=True, text=True)
    if res.returncode != 0:
        sys.exit(f"stripe {' '.join(args)} failed:\n{res.stderr}")
    out = json.loads(res.stdout)
    if "error" in out:
        sys.exit(f"stripe {' '.join(args)}: {out['error'].get('message')}")
    return out


def wait_for_event(type_: str, object_id: str, status: str | None = None, timeout: float = 180) -> dict:
    """Waits for Stripe to send an event of a type about an object (optionally in a status) and returns the newest."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for e in stripe("events", "list", "--limit", "50", "-d", f"type={type_}")["data"]:
            o = e["data"]["object"]
            ids = {o.get("id"), o.get("charge") if isinstance(o.get("charge"), str) else None}
            if object_id in ids and (status is None or o.get("status") == status):
                return e
        time.sleep(5)
    sys.exit(f"no {type_} event for {object_id} after {timeout:.0f}s")


def scrub(value):
    """Blanks URLs, which carry tokens (hosted invoice pages, receipts), and the Stripe account's id."""
    if isinstance(value, dict):
        return {k: ("https://redacted.example/" if isinstance(v, str) and v.startswith("https://") else scrub(v)) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    if isinstance(value, str) and value.startswith("acct_"):
        return "acct_1EXAMPLEtestACCT0"
    return value


def save(name: str, obj: dict) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / f"{name}.json").write_text(json.dumps(scrub(obj), indent=2, sort_keys=True) + "\n")
    print(f"  {name}.json")


def capture_free() -> None:
    print("A subscription that starts with a free trial")
    customer = stripe("customers", "create", "-d", "email=family@example.com", "-d", "description=partners fixture capture",
                      "-d", "payment_method=pm_card_visa", "-d", "invoice_settings[default_payment_method]=pm_card_visa")
    price = stripe("prices", "create", "-d", "unit_amount=1000", "-d", "currency=usd", "-d", "recurring[interval]=month",
                   "-d", "product_data[name]=Cadence Family")
    sub = stripe("subscriptions", "create", "-d", f"customer={customer['id']}", "-d", f"items[0][price]={price['id']}",
                 "-d", "trial_period_days=30", "-d", "metadata[referral_code]=SARAH")
    try:
        save("invoice.paid.trial", wait_for_event("invoice.paid", sub["latest_invoice"]))
    finally:
        subprocess.run(["stripe", "subscriptions", "cancel", sub["id"], "--confirm"], capture_output=True, text=True)

    print("A one-time checkout with 100% off")
    coupon = stripe("coupons", "create", "-d", "percent_off=100", "-d", "duration=once")
    session = stripe("checkout", "sessions", "create", "-d", "mode=payment", "-d", "client_reference_id=SARAH",
                     "-d", "line_items[0][quantity]=1", "-d", "line_items[0][price_data][currency]=usd",
                     "-d", "line_items[0][price_data][unit_amount]=4000",
                     "-d", "line_items[0][price_data][product_data][name]=Harbor license",
                     "-d", f"discounts[0][coupon]={coupon['id']}", "-d", "success_url=https://example.com/")
    print(f"  Open this and finish the checkout, as family@example.com, within 10 minutes:\n  {session['url']}")
    save("checkout.session.completed.free", wait_for_event("checkout.session.completed", session["id"], timeout=600))


def capture_changes() -> None:
    customer = stripe("customers", "create", "-d", "email=family@example.com", "-d", "description=partners fixture capture",
                      "-d", "payment_method=pm_card_visa", "-d", "invoice_settings[default_payment_method]=pm_card_visa")
    monthly = stripe("prices", "create", "-d", "unit_amount=1000", "-d", "currency=usd", "-d", "recurring[interval]=month",
                     "-d", "product_data[name]=Cadence Family")
    yearly = stripe("prices", "create", "-d", "unit_amount=10000", "-d", "currency=usd", "-d", "recurring[interval]=year",
                    "-d", f"product={monthly['product']}")
    sub = stripe("subscriptions", "create", "-d", f"customer={customer['id']}", "-d", f"items[0][price]={monthly['id']}",
                 "-d", "metadata[referral_code]=SARAH")
    item = sub["items"]["data"][0]["id"]
    try:
        wait_for_event("invoice.paid", sub["latest_invoice"])

        print("A seat added part-way through the period, invoiced at once")
        seat = stripe("subscriptions", "update", sub["id"], "-d", f"items[0][id]={item}", "-d", "items[0][quantity]=2",
                      "-d", "proration_behavior=always_invoice")
        save("invoice.paid.seat", wait_for_event("invoice.paid", seat["latest_invoice"]))

        print("A one-off item invoiced on the subscription")
        stripe("invoiceitems", "create", "-d", f"customer={customer['id']}", "-d", f"subscription={sub['id']}",
               "-d", "amount=500", "-d", "currency=usd", "-d", "description=Setup help")
        one_off = stripe("invoices", "create", "-d", f"customer={customer['id']}", "-d", f"subscription={sub['id']}")
        stripe("invoices", "pay", one_off["id"])
        save("invoice.paid.item", wait_for_event("invoice.paid", one_off["id"]))

        print("A change to the yearly plan, which starts a new period")
        restart = stripe("subscriptions", "update", sub["id"], "-d", f"items[0][id]={item}", "-d", f"items[0][price]={yearly['id']}",
                         "-d", "proration_behavior=always_invoice")
        save("invoice.paid.restart", wait_for_event("invoice.paid", restart["latest_invoice"]))
    finally:
        subprocess.run(["stripe", "subscriptions", "cancel", sub["id"], "--confirm"], capture_output=True, text=True)

    print("A free trial ended early, by the customer starting their plan")
    trial = stripe("subscriptions", "create", "-d", f"customer={customer['id']}", "-d", f"items[0][price]={monthly['id']}",
                   "-d", "trial_period_days=30", "-d", "metadata[referral_code]=SARAH")
    try:
        wait_for_event("invoice.paid", trial["latest_invoice"])
        started = stripe("subscriptions", "update", trial["id"], "-d", "trial_end=now")
        save("invoice.paid.trial_ended", wait_for_event("invoice.paid", started["latest_invoice"]))
    finally:
        subprocess.run(["stripe", "subscriptions", "cancel", trial["id"], "--confirm"], capture_output=True, text=True)


def main() -> None:
    account = stripe("events", "list", "--limit", "1")
    if account["data"] and account["data"][0]["livemode"]:
        sys.exit("The Stripe CLI is in live mode; sign in to a sandbox or test mode.")
    if "--free" in sys.argv[1:]:
        return capture_free()
    if "--changes" in sys.argv[1:]:
        return capture_changes()

    print("Cadence: a subscription carrying a referral code")
    customer = stripe("customers", "create", "-d", "email=family@example.com", "-d", "description=partners fixture capture",
                      "-d", "payment_method=pm_card_visa", "-d", "invoice_settings[default_payment_method]=pm_card_visa")
    price = stripe("prices", "create", "-d", "unit_amount=1000", "-d", "currency=usd", "-d", "recurring[interval]=month",
                   "-d", "product_data[name]=Cadence Family")
    sub = stripe("subscriptions", "create", "-d", f"customer={customer['id']}", "-d", f"items[0][price]={price['id']}",
                 "-d", "metadata[referral_code]=SARAH")
    invoice_id = sub["latest_invoice"]
    paid = wait_for_event("invoice.paid", invoice_id)
    payments = stripe("invoice_payments", "list", "-d", f"invoice={invoice_id}", "-d", "status=paid", "-d", "limit=100")
    pi = payments["data"][0]["payment"]["payment_intent"]

    print("A partial refund of it")
    stripe("refunds", "create", "-d", f"payment_intent={pi}", "-d", "amount=400")
    charge_id = stripe("payment_intents", "retrieve", pi)["latest_charge"]
    refunded = wait_for_event("charge.refunded", charge_id)

    print("A payment that is disputed")
    no_redirects = ["-d", "automatic_payment_methods[enabled]=true", "-d", "automatic_payment_methods[allow_redirects]=never"]
    disputed = stripe("payment_intents", "create", "-d", "amount=4320", "-d", "currency=usd",
                      "-d", "payment_method=pm_card_createDispute", "-d", "confirm=true", *no_redirects)
    dispute = wait_for_event("charge.dispute.created", disputed["latest_charge"])

    print("A refund that fails")
    failing = stripe("payment_intents", "create", "-d", "amount=4320", "-d", "currency=usd",
                     "-d", "payment_method=pm_card_refundFail", "-d", "confirm=true", *no_redirects)
    stripe("refunds", "create", "-d", f"payment_intent={failing['id']}")
    failing_refunded = wait_for_event("charge.refunded", failing["latest_charge"])
    refund_failed = wait_for_event("charge.refund.updated", failing["latest_charge"], status="failed")

    print("Harbor: a Checkout session carrying a referral code")
    subprocess.run(["stripe", "trigger", "checkout.session.completed", "--override", "checkout_session:client_reference_id=SARAH"],
                   check=True, capture_output=True)
    session = None
    for _ in range(36):
        for e in stripe("events", "list", "--limit", "10", "-d", "type=checkout.session.completed")["data"]:
            if e["data"]["object"].get("client_reference_id") == "SARAH" and e["created"] >= paid["created"]:
                session = e
                break
        if session:
            break
        time.sleep(5)
    if not session:
        sys.exit("no checkout.session.completed event naming SARAH")

    print(f"Saving to {OUT}")
    save("invoice.paid", paid)
    save("invoice_payments", payments)
    save("charge.refunded.partial", refunded)
    save("charge.dispute.created", dispute)
    save("charge.refunded.full", failing_refunded)
    save("charge.refund.updated.failed", refund_failed)
    save("checkout.session.completed", session)

    # Cancel the subscription so the sandbox isn't left with one renewing every month.
    res = subprocess.run(["stripe", "subscriptions", "cancel", sub["id"], "--confirm"], capture_output=True, text=True)
    if res.returncode != 0:
        print(f"Couldn't cancel {sub['id']}; cancel it in the dashboard:\n{res.stderr}", file=sys.stderr)


if __name__ == "__main__":
    main()
