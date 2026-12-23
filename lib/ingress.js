// Pure functions on the tunnel's ingress rules. cloudflared uses the first rule that matches, and
// the last rule must be a catch-all without a hostname, so order matters.

const CATCH_ALL = { service: "http_status:404" };

/** Comparable route name. Names made elsewhere can carry stray spaces or capitals. */
export const routeName = entry => (entry.hostname || "").trim().toLowerCase();

const matches = (entry, hostname) => {
  const name = routeName(entry);
  return !name || name === hostname || (name.startsWith("*.") && hostname.endsWith(name.slice(1)));
};

function withCatchAll(ingress) {
  const last = ingress.at(-1);
  return last && !routeName(last) && !last.path ? ingress : [...ingress, CATCH_ALL];
}

/** Adds a route before the first wildcard or catch-all that would otherwise answer for it. */
export function addRoute(ingress, route) {
  const rules = withCatchAll(ingress);
  const at = rules.findIndex(entry => matches(entry, route.hostname));
  return [...rules.slice(0, at), route, ...rules.slice(at)];
}

/** Removes every rule of a hostname, including path rules. Other rules stay untouched. */
export const removeRoute = (ingress, hostname) =>
  withCatchAll(ingress.filter(entry => routeName(entry) !== hostname));

/** The rules of a hostname; with `path` defined only the rule for that path ("" = no path). */
export const findRoutes = (ingress, hostname, path) =>
  ingress.filter(entry => routeName(entry) === hostname && (path === undefined || (entry.path || "") === path));
