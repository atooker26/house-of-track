"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ActionResult } from "@/lib/admin/auth";
import { saveDiscount, setDiscountActive, type DiscountInput } from "@/lib/admin/actions/discounts";
import { pacificInputToIso } from "@/lib/admin/format";
import { dollarsToCents } from "./DropForm";
import Msg from "./Msg";

export type DiscountFormValues = {
  id?: number;
  code: string;
  kind: "percent" | "fixed";
  percent: string;
  amount: string;
  active: boolean;
  expiresAt: string;
  usageLimit: string;
  minimum: string;
};

const EMPTY: DiscountFormValues = {
  code: "",
  kind: "percent",
  percent: "",
  amount: "",
  active: true,
  expiresAt: "",
  usageLimit: "",
  minimum: "",
};

export function DiscountForm({ initial }: { initial?: DiscountFormValues | null }) {
  const router = useRouter();
  const [v, setV] = useState<DiscountFormValues>(initial ?? EMPTY);
  const [r, setR] = useState<ActionResult | null>(null);
  const [pending, start] = useTransition();
  const set = <K extends keyof DiscountFormValues>(k: K, val: DiscountFormValues[K]) => setV((p) => ({ ...p, [k]: val }));

  return (
    <form
      className="adm-form"
      onSubmit={(e) => {
        e.preventDefault();
        let percentOff: number | null = null;
        let amountOffCents: number | null = null;
        if (v.kind === "percent") {
          percentOff = Number(v.percent);
          if (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > 100) {
            setR({ ok: false, error: "Enter a percent from 1 to 100." });
            return;
          }
        } else {
          if (!v.amount.trim()) {
            setR({ ok: false, error: "Enter a dollar amount off, like 10 or 10.50." });
            return;
          }
          amountOffCents = dollarsToCents(v.amount);
          if (!Number.isInteger(amountOffCents) || amountOffCents <= 0) {
            setR({ ok: false, error: "Enter a dollar amount off, like 10 or 10.50." });
            return;
          }
        }
        const usageLimit = v.usageLimit.trim() ? Number(v.usageLimit) : null;
        if (usageLimit !== null && (!Number.isInteger(usageLimit) || usageLimit < 1)) {
          setR({ ok: false, error: "Usage limit should be a whole number, or left blank." });
          return;
        }
        let minSubtotalCents: number | null = null;
        if (v.minimum.trim()) {
          minSubtotalCents = dollarsToCents(v.minimum);
          if (!Number.isInteger(minSubtotalCents) || minSubtotalCents <= 0) {
            setR({ ok: false, error: "Minimum should be a dollar amount, like 40, or left blank." });
            return;
          }
        }
        const input: DiscountInput = {
          ...(v.id ? { id: v.id } : {}),
          code: v.code,
          kind: v.kind,
          percentOff,
          amountOffCents,
          active: v.active,
          expiresAt: pacificInputToIso(v.expiresAt),
          usageLimit,
          minSubtotalCents,
        };
        start(async () => {
          const res = await saveDiscount(input);
          setR(res);
          if (res.ok) router.refresh();
        });
      }}
    >
      <div className="adm-row">
        <div className="adm-field">
          <label htmlFor="d-code">Code</label>
          <input className="adm-input" id="d-code" required value={v.code} onChange={(e) => set("code", e.target.value)} placeholder="TRACKTEST" autoComplete="off" />
          <span className="hint">Letters, numbers, and dashes. Buyers can type it in any case.</span>
        </div>
        <div className="adm-field">
          <label htmlFor="d-kind">Kind</label>
          <select id="d-kind" value={v.kind} onChange={(e) => set("kind", e.target.value === "fixed" ? "fixed" : "percent")}>
            <option value="percent">Percent off</option>
            <option value="fixed">Fixed amount off</option>
          </select>
        </div>
        {v.kind === "percent" ? (
          <div className="adm-field">
            <label htmlFor="d-percent">Percent</label>
            <input className="adm-input" id="d-percent" required inputMode="numeric" value={v.percent} onChange={(e) => set("percent", e.target.value)} placeholder="100" />
            <span className="hint">Off the item price. Shipping stays as it is.</span>
          </div>
        ) : (
          <div className="adm-field">
            <label htmlFor="d-amount">Amount off</label>
            <div className="adm-prefix">
              <span>$</span>
              <input className="adm-input" id="d-amount" required inputMode="decimal" value={v.amount} onChange={(e) => set("amount", e.target.value)} placeholder="10" />
            </div>
            <span className="hint">Off the item price, never below $0. Shipping stays as it is.</span>
          </div>
        )}
      </div>
      <div className="adm-row three">
        <div className="adm-field">
          <label htmlFor="d-exp">Expires (Pacific)</label>
          <input className="adm-input" id="d-exp" type="datetime-local" value={v.expiresAt} onChange={(e) => set("expiresAt", e.target.value)} />
          <span className="hint">Blank means it doesn&rsquo;t expire.</span>
        </div>
        <div className="adm-field">
          <label htmlFor="d-limit">Usage limit</label>
          <input className="adm-input" id="d-limit" inputMode="numeric" value={v.usageLimit} onChange={(e) => set("usageLimit", e.target.value)} placeholder="5" />
          <span className="hint">Blank means unlimited. An open checkout holds one use.</span>
        </div>
        <div className="adm-field">
          <label htmlFor="d-min">Minimum subtotal</label>
          <div className="adm-prefix">
            <span>$</span>
            <input className="adm-input" id="d-min" inputMode="decimal" value={v.minimum} onChange={(e) => set("minimum", e.target.value)} placeholder="Optional" />
          </div>
          <span className="hint">Merchandise only, before the discount.</span>
        </div>
      </div>
      <label className="adm-check">
        <input type="checkbox" checked={v.active} onChange={(e) => set("active", e.target.checked)} />
        Active
      </label>
      <div className="adm-actions">
        <button className="adm-btn primary" type="submit" disabled={pending}>
          {pending ? "Saving…" : v.id ? "Save code" : "Create code"}
        </button>
      </div>
      <Msg r={r} />
    </form>
  );
}

export function DiscountActiveToggle({ id, active }: { id: number; active: boolean }) {
  const router = useRouter();
  const [r, setR] = useState<ActionResult | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="adm-actions" style={{ justifyContent: "flex-end" }}>
      <button
        type="button"
        className={`adm-btn sm ${active ? "danger" : "ghost"}`}
        disabled={pending}
        onClick={() =>
          start(async () => {
            setR(await setDiscountActive(id, !active));
            router.refresh();
          })
        }
      >
        {active ? "Disable" : "Enable"}
      </button>
      <Msg r={r} />
    </div>
  );
}
