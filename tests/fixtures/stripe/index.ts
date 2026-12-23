/**
 * Real Stripe events, captured from the Cadence sandbox by
 * scripts/capture-stripe-fixtures.py at the account's API version. Imported
 * as JSON so both suites (Node and the Workers runtime) can load them.
 *
 * They belong together: the partial refund is of the invoice's payment, and
 * the full refund and its failure are of one payment.
 */
import disputeCreated from "./charge.dispute.created.json"
import refundFailed from "./charge.refund.updated.failed.json"
import refundedFull from "./charge.refunded.full.json"
import refundedPartial from "./charge.refunded.partial.json"
import sessionCompleted from "./checkout.session.completed.json"
import invoicePaid from "./invoice.paid.json"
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
})
