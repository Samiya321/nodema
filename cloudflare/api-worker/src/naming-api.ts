// Naming template: read, preview and save.
import { catalogPage } from "./catalog.js";
import { body, json, type Rows, text } from "./http.js";

export type NamingContext = {
  rows: Rows;
  transact: (sql: string) => Promise<unknown>;
  template: () => Promise<string>;
  freshnessHours: number;
};

export async function handleNaming(
  request: Request,
  { rows, transact, template, freshnessHours }: NamingContext,
): Promise<Response | undefined> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method;
  if (path === "/api/naming-rules" && method === "GET")
    return json({
      template: await template(),
      history: await rows(
        "SELECT * FROM naming_revisions ORDER BY created_at DESC LIMIT 50",
      ),
    });
  if (
    path.startsWith("/api/naming-rules") &&
    ["POST", "PUT"].includes(method)
  ) {
    const data = await body(request),
      tpl = text(data.template);
    // PostgreSQL renders every production name; validate with the same function.
    await rows(
      "SELECT nodema_validate_template($1)",
      [tpl],
      "INVALID_NAME_TEMPLATE",
    );
    if (path.endsWith("/preview"))
      return json(
        (
          await catalogPage(
            rows,
            tpl,
            freshnessHours,
            {},
            "short_id:asc",
            0,
            20,
          )
        ).items.map((n) => ({ id: n.id, name: n.name })),
      );
    await transact("BEGIN");
    try {
      await rows(
        "INSERT INTO naming_rules(id,template) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET template=excluded.template,updated_at=NOW()",
        [tpl],
      );
      await rows("INSERT INTO naming_revisions(id,template) VALUES($1,$2)", [
        crypto.randomUUID(),
        tpl,
      ]);
      await transact("COMMIT");
    } catch (error) {
      await transact("ROLLBACK");
      throw error;
    }
    return json({ template: tpl });
  }
  return undefined;
}
