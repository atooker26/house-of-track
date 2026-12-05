import Link from "next/link";
import { desc } from "drizzle-orm";
import { getDb } from "@/db";
import { discountCodes } from "@/db/schema";
import { requireAdmin } from "@/lib/admin/auth";
import { fmtDate, toPacificInput } from "@/lib/admin/format";
import { formatCents } from "@/lib/shop/catalog";
import { DiscountActiveToggle, DiscountForm, type DiscountFormValues } from "@/components/admin/Discounts";

function money(cents: number): string {
  return (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2);
}

function toForm(r: typeof discountCodes.$inferSelect): DiscountFormValues {
  return {
    id: r.id,
    code: r.code,
    kind: r.kind,
    percent: r.percentOff ? String(r.percentOff) : "",
    amount: r.amountOffCents ? money(r.amountOffCents) : "",
    active: r.active === 1,
    expiresAt: toPacificInput(r.expiresAt),
    usageLimit: r.usageLimit ? String(r.usageLimit) : "",
    minimum: r.minSubtotalCents ? money(r.minSubtotalCents) : "",
  };
}

export default async function DiscountsPage({ searchParams }: { searchParams: Promise<{ edit?: string }> }) {
  await requireAdmin();
  const edit = Number((await searchParams).edit);
  const db = await getDb();
  const rows = await db.select().from(discountCodes).orderBy(desc(discountCodes.createdAt));
  const editing = Number.isInteger(edit) ? (rows.find((r) => r.id === edit) ?? null) : null;

  return (
    <>
      <header className="adm-head">
        <div>
          <h1>Discounts</h1>
          <p>Codes are checked on the server when someone checks out. The price in the browser is never trusted.</p>
        </div>
      </header>

      <section className="adm-card">
        <h2>{editing ? `Edit ${editing.code}` : "New code"}</h2>
        {editing ? (
          <p className="adm-note" style={{ marginTop: 0 }}>
            Used {editing.timesUsed} time{editing.timesUsed === 1 ? "" : "s"}
            {editing.usageLimit ? ` of ${editing.usageLimit}` : ""}. Open checkouts count until they expire.{" "}
            <Link href="/admin/discounts">New code instead</Link>
          </p>
        ) : (
          <p className="adm-note" style={{ marginTop: 0 }}>
            A percent or a fixed amount off the item. Shipping is not discounted. Disable a code to stop new uses; past orders keep the code they used.
          </p>
        )}
        <DiscountForm key={editing?.id ?? "new"} initial={editing ? toForm(editing) : null} />
      </section>

      <section className="adm-card">
        <h2>Codes</h2>
        {rows.length === 0 ? (
          <p className="adm-empty">No codes yet.</p>
        ) : (
          <div className="adm-scroll">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Off</th>
                  <th>Status</th>
                  <th className="num">Used</th>
                  <th>Expires</th>
                  <th>Minimum</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link className="row-link" href={`/admin/discounts?edit=${r.id}`}>
                        {r.code}
                      </Link>
                    </td>
                    <td>{r.kind === "percent" ? `${r.percentOff}%` : formatCents(r.amountOffCents ?? 0)}</td>
                    <td>
                      <span className={`adm-pill ${r.active === 1 ? "open" : "ended"}`}>{r.active === 1 ? "Active" : "Off"}</span>
                    </td>
                    <td className="num">
                      {r.timesUsed}
                      {r.usageLimit ? ` / ${r.usageLimit}` : ""}
                    </td>
                    <td>{r.expiresAt ? fmtDate(r.expiresAt) : "—"}</td>
                    <td>{r.minSubtotalCents ? formatCents(r.minSubtotalCents) : "—"}</td>
                    <td className="num">
                      <DiscountActiveToggle id={r.id} active={r.active === 1} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
