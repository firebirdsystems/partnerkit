/** The admin's page frame. */

import { page } from "../html"

const NAV: [string, string][] = [
  ["/admin", "Partners"],
  ["/admin/payouts", "Payouts"],
  ["/admin/campaigns", "Campaigns"],
  ["/admin/reversed", "Reversed"],
  ["/admin/unrecorded", "Not recorded"],
  ["/admin/email", "Email partners"],
  ["/admin/test", "Test"],
  ["/admin/year", "By year"],
]

export const render = (title: string, body: string) =>
  page(`${title} · Partners admin`, body, { nav: NAV, brand: "Partners admin" })
