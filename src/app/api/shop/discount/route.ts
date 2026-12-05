import { NextResponse, type NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { discountCodes } from "@/db/schema";
import { MAX_QTY } from "@/lib/shop/orders";
import {
  assessDiscount,
  discountAppliedMessage,
  discountLeavesUnpayableCharge,
  discountRejectionMessage,
  loadOpenMerchandise,
  normalizeDiscountCode,
  payableTotal,
} from "@/lib/shop/discounts";

export const runtime = "nodejs";

const Body = z.object({
  variantId: z.number().int().positive(),
  qty: z.number().int().min(1).max(MAX_QTY),
  code: z.string().trim().max(40),
});

const STATUS = { NOT_FOUND: 404, NOT_OPEN: 409 } as const;

/**
 * Check a code without reserving stock or a use. Checkout runs the same rules
 * again and ignores any price the browser sends.
 */
export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "VALIDATION", message: "Enter a code." } }, { status: 400 });
  }

  const db = await getDb();
  const loaded = await loadOpenMerchandise(db, parsed.data.variantId, parsed.data.qty);
  if (!loaded.ok) {
    return NextResponse.json({ error: { code: loaded.code, message: loaded.message } }, { status: STATUS[loaded.code] });
  }

  const code = normalizeDiscountCode(parsed.data.code);
  const [row] = code ? await db.select().from(discountCodes).where(eq(discountCodes.code, code)) : [];
  const assessment = assessDiscount(row ?? null, loaded.subtotalCents, new Date());
  if (!assessment.ok) {
    return NextResponse.json(
      { error: { code: "BAD_CODE", message: discountRejectionMessage(assessment.reason, assessment.minSubtotalCents) } },
      { status: 400 },
    );
  }

  const totalCents = payableTotal(loaded.subtotalCents, loaded.shippingCents, assessment.discountCents);
  if (discountLeavesUnpayableCharge(totalCents, assessment.discountCents)) {
    return NextResponse.json(
      { error: { code: "BAD_CODE", message: discountRejectionMessage("too_small") } },
      { status: 400 },
    );
  }

  return NextResponse.json({
    valid: true,
    code: row?.code ?? code,
    discountCents: assessment.discountCents,
    subtotalCents: loaded.subtotalCents,
    shippingCents: loaded.shippingCents,
    totalCents,
    message: discountAppliedMessage(row?.code ?? code, assessment.discountCents, loaded.shippingCents, totalCents),
  });
}
