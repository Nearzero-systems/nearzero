/**
 * The audit log's address (spec 49.7): which filters are on, and links that keep them. The page,
 * its pager and its export all read the same names: who, area, from, to and q.
 */

export const AUDIT_FILTERS = ["q", "who", "area", "from", "to"] as const;
export type AuditFilter = (typeof AUDIT_FILTERS)[number];
export type AuditQuery = Partial<Record<AuditFilter, string>>;

export function auditQuery(params: URLSearchParams): AuditQuery {
  const query: AuditQuery = {};
  for (const name of AUDIT_FILTERS) {
    const value = params.get(name)?.trim();
    if (value) query[name] = value.slice(0, 200);
  }
  return query;
}

/** The filters as a query string, with what else a link needs (a cursor, a format, the zone). */
export function auditSearch(
  query: AuditQuery,
  extra: Record<string, string | null | undefined> = {},
): string {
  const params = new URLSearchParams();
  for (const name of AUDIT_FILTERS) if (query[name]) params.set(name, query[name]);
  for (const [name, value] of Object.entries(extra)) if (value) params.set(name, value);
  return params.toString();
}
