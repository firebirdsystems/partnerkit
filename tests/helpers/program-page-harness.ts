/**
 * Shared by tests/program-page*.test.ts: a company whose program page the
 * service hosts, an in-memory D1, a fake email binding, and request helpers
 * that wait for the Worker's waitUntil work, as the runtime does.
 */
import type { ProgramConfig } from "../../src/config"
import type { Env } from "../../src/env"
import worker from "../../src/service"
import { createD1 } from "./d1"
import { fakeEmail } from "./email"

export const ORIGIN = "https://partners.acme.example"

/** A company with no site of its own: the service hosts its program page. */
export const ACME: ProgramConfig = {
  company: "Acme & Co",
  site: ORIGIN,
  programPath: "/program",
  cookieDays: 45,
  products: {
    widget: {
      name: "Widget <1>",
      url: "https://widget.example/?a=1",
      blurb: "",
      sale: "one_time",
      terms: { rateBps: 1250, months: null, holdDays: 14 },
      item: "license",
    },
    club: {
      name: "Club",
      url: "https://club.example/",
      blurb: "",
      sale: "subscription",
      terms: { rateBps: 2000, months: 6, holdDays: 30 },
      termsNote: "Gift cards don't count.",
    },
    old: {
      name: "Old",
      url: "https://old.example/",
      blurb: "",
      sale: "subscription",
      terms: { rateBps: 500, months: null, holdDays: 0 },
      unlisted: true,
    },
  },
}

export const FORM = {
  name: "Sam Smith",
  email: "sam@example.com",
  paypal_email: "",
  about: "I review apps.",
  code: "SAMPOD",
}

export interface ProgramPageHarness {
  db: ReturnType<typeof createD1>
  email: ReturnType<typeof fakeEmail>
  env: Env
  call(path: string, init?: RequestInit): Promise<Response>
  /** Posts the application form. origin: null sends no Origin header. */
  apply(form: Record<string, string>, origin?: string | null): Promise<Response>
}

export function programPageHarness(): ProgramPageHarness {
  const db = createD1()
  const email = fakeEmail()
  const h: ProgramPageHarness = {
    db,
    email,
    env: { DB: db, EMAIL: email, EMAIL_FROM: "partners@acme.example", ADMIN_EMAIL: "admin@acme.example" },
    async call(path, init = {}) {
      const pending: Promise<unknown>[] = []
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), h.env, {
        waitUntil: (p) => void pending.push(p),
      })
      await Promise.all(pending)
      return res
    },
    apply(form, origin = ORIGIN) {
      return h.call("/apply", {
        method: "POST",
        body: new URLSearchParams(form).toString(),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...(origin === null ? {} : { Origin: origin }),
        },
      })
    },
  }
  return h
}
