/** Route tables for the admin and the portal. */

type Handler<C> = (request: C, param: string) => Response | Promise<Response>

/** A path, or a pattern whose first group is the handler's `param`. */
export type Route<C> = [path: string | RegExp, handler: Handler<C>]

const notFound = () => new Response("Not found", { status: 404 })

/** Runs the first route that matches, or answers 404. */
export async function route<C>(routes: Route<C>[], path: string, request: C): Promise<Response> {
  for (const [at, handler] of routes) {
    if (typeof at === "string") {
      if (at === path) return handler(request, "")
      continue
    }
    const match = at.exec(path)
    if (match) return handler(request, match[1])
  }
  return notFound()
}
