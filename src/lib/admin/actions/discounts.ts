"use server";

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { discountCodes, DISCOUNT_KINDS } from "@/db/schema";
import { adminOrError, NOT_ALLOWED, type ActionResult } from "@/lib/admin/auth";
import { normalizeDiscountCode } from "@/lib/shop/discounts";

function refresh() {
  revalidatePath("/admin/discounts");
}

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.cause?.code ?? e?.code;
}

const discountSchema = z
  .object({
    id: z.number().int().positive().optional(),
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9-]{3,32}$/, "Use 3–32 letters, numbers, or dashes."),
    kind: z.enum(DISCOUNT_KINDS),
    percentOff: z.number().int().min(1).max(100).nullable(),
    amountOffCents: z.number().int().positive().max(1_000_000).nullable(),
    active: z.boolean(),
    expiresAt: z.string().transform((s, ctx) => {
      if (!s) return null;
      const d = new Date(s);
      if (Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: "custom", message: "That expiry isn't a real date." });
        return z.NEVER;
      }
      return d;
    }),
    usageLimit: z.number().int().positive().max(1_000_000).nullable(),
    minSubtotalCents: z.number().int().positive().max(1_000_000).nullable(),
  })
  .superRefine((d, ctx) => {
    if (d.kind === "percent" && d.percentOff == null) {
      ctx.addIssue({ code: "custom", message: "Enter a percent from 1 to 100." });
    }
    if (d.kind === "fixed" && d.amountOffCents == null) {
      ctx.addIssue({ code: "custom", message: "Enter a dollar amount off, like 10 or 10.50." });
    }
  });

export type DiscountInput = z.input<typeof discountSchema>;

export async function saveDiscount(input: DiscountInput): Promise<ActionResult> {
  if (!(await adminOrError())) return NOT_ALLOWED;
  const p = discountSchema.safeParse({ ...input, code: normalizeDiscountCode(input.code) });
  if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Check the form" };
  const data = p.data;
  const values = {
    code: data.code,
    kind: data.kind,
    percentOff: data.kind === "percent" ? data.percentOff : null,
    amountOffCents: data.kind === "fixed" ? data.amountOffCents : null,
    active: data.active ? 1 : 0,
    expiresAt: data.expiresAt,
    usageLimit: data.usageLimit,
    minSubtotalCents: data.minSubtotalCents,
    updatedAt: new Date(),
  };
  const db = await getDb();
  try {
    if (data.id) {
      const updated = await db.update(discountCodes).set(values).where(eq(discountCodes.id, data.id)).returning({ id: discountCodes.id });
      if (!updated.length) return { ok: false, error: "That code is gone." };
    } else {
      await db.insert(discountCodes).values(values);
    }
  } catch (err) {
    if (pgCode(err) === "23505") return { ok: false, error: "That code already exists." };
    if (pgCode(err) === "23514") return { ok: false, error: "That discount doesn't fit the rules. Check the amount and the code." };
    throw err;
  }
  refresh();
  return { ok: true, message: data.id ? `${data.code} saved.` : `${data.code} is ready to use.` };
}

export async function setDiscountActive(id: number, active: boolean): Promise<ActionResult> {
  if (!(await adminOrError())) return NOT_ALLOWED;
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "That code is gone." };
  const db = await getDb();
  const updated = await db
    .update(discountCodes)
    .set({ active: active ? 1 : 0, updatedAt: new Date() })
    .where(eq(discountCodes.id, id))
    .returning({ code: discountCodes.code });
  if (!updated.length) return { ok: false, error: "That code is gone." };
  refresh();
  return { ok: true, message: active ? `${updated[0].code} is active.` : `${updated[0].code} is disabled.` };
}
