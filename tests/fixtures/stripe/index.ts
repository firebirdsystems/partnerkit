/**
 * Real Stripe events, captured from the Cadence sandbox by
 * scripts/capture-stripe-fixtures.py at the account's API version. Imported
 * as JSON so both suites (Node and the Workers runtime) can load them.
 *
 * They belong together: the partial refund is of the invoice's payment, and
 * the full refund and its failure are of one payment. The two sales for
 * nothing stand alone (--free), and so do the invoices that aren't a
 * subscription's first or a renewal (--changes).
 */
import disputeCreated from "./charge.dispute.created.json"
import refundFailed from "./charge.refund.updated.failed.json"
import refundedFull from "./charge.refunded.full.json"
import refundedPartial from "./charge.refunded.partial.json"
import sessionFree from "./checkout.session.completed.free.json"
import sessionCompleted from "./checkout.session.completed.json"
import invoiceItem from "./invoice.paid.item.json"
import invoicePaid from "./invoice.paid.json"
import invoiceRestart from "./invoice.paid.restart.json"
import invoiceSeat from "./invoice.paid.seat.json"
import invoiceTrial from "./invoice.paid.trial.json"
import invoiceTrialEnded from "./invoice.paid.trial_ended.json"
import invoicePayments from "./invoice_payments.json"

export interface Event {
  id: string
  type: string
  created: number
  livemode: boolean
  api_version: string
  data: { object: Record<string, any> }
}

const as = (e: unknown) => structuredClone(e) as Event

/** Fresh copies, so a test can change one without touching the others. */
export const fixtures = () => ({
  invoicePaid: as(invoicePaid),
  /** Stripe's answer to GET /v1/invoice_payments?invoice=<invoicePaid's invoice>&status=paid&limit=100. */
  invoicePayments: structuredClone(invoicePayments) as { data: { payment: { payment_intent: string } }[] },
  refundedPartial: as(refundedPartial),
  disputeCreated: as(disputeCreated),
  refundedFull: as(refundedFull),
  refundFailed: as(refundFailed),
  sessionCompleted: as(sessionCompleted),
  /** The first invoice of a subscription that starts with a free trial. */
  invoiceTrial: as(invoiceTrial),
  /** A one-time checkout with 100% off: "paid", with no payment. */
  sessionFree: as(sessionFree),
  /** A seat added part-way through a period, invoiced at once. */
  invoiceSeat: as(invoiceSeat),
  /** A one-off item invoiced on the subscription. */
  invoiceItem: as(invoiceItem),
  /** A change from the monthly plan to the yearly one, which starts a new period. */
  invoiceRestart: as(invoiceRestart),
  /** The first paid invoice of a free trial ended early (trial_end=now). */
  invoiceTrialEnded: as(invoiceTrialEnded),
})
