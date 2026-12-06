import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { getDb } from "@/db";
import { formatCents, formatShipsBy, getProductPage, type ShopDrop } from "@/lib/shop/catalog";
import { checkoutOpen, testModeCheckout } from "@/lib/shop/stripe";
import { eyebrowFor, getDropTagline } from "@/lib/shop/tagline";
import BuyBox from "./BuyBox";
import NotifyForm from "./NotifyForm";
import ProductGallery from "./ProductGallery";

type Props = { params: Promise<{ slug: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const page = await getProductPage(await getDb(), slug);
  if (!page) return { title: "Shop — House of Track" };
  const title = `${page.product.name} — House of Track`;
  const description = page.product.description.slice(0, 160) || `${page.product.name} from ${page.drop.title}.`;
  const cover = page.product.images[0];
  // A shared link should show the product, not the site logo.
  const images = cover ? [{ url: cover, alt: page.product.name }] : undefined;
  return {
    title,
    description,
    openGraph: { title, description, type: "website", ...(images ? { images } : {}) },
    twitter: { card: images ? "summary_large_image" : "summary", title, description, ...(images ? { images } : {}) },
  };
}

function closedLabel(drop: ShopDrop): string | null {
  if (drop.phase === "ended") return "This drop has ended";
  if (drop.phase === "upcoming") {
    return drop.startsAt
      ? `Opens ${drop.startsAt.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" })} PT`
      : "Not open yet";
  }
  if (!checkoutOpen()) return "Opening soon";
  return null;
}

export default async function ProductPage({ params, searchParams }: Props) {
  await connection();
  const { slug } = await params;
  // ?qty=N (the abandoned-checkout email's link) starts the stepper where they left it.
  // BuyBox still clamps it to the cap and to what's in stock.
  const qtyParam = (await searchParams)?.qty;
  const initialQty = Number.parseInt(Array.isArray(qtyParam) ? (qtyParam[0] ?? "") : (qtyParam ?? ""), 10);
  const db = await getDb();
  const page = await getProductPage(db, slug);
  if (!page) notFound();
  const { drop, product } = page;
  const tagline = await getDropTagline(db, drop.id);
  const canBuy = drop.phase === "open" && checkoutOpen();

  return (
    <section className="section shop-product">
      <div className="wrap">
        <p className="shop-crumb">
          <Link href="/shop">Shop</Link> / {drop.title}
        </p>
        <div className="shop-product-grid">
          <ProductGallery images={product.images} name={product.name} soldOut={product.soldOut} />

          <div className="shop-product-info">
            <p className="eyebrow coral">{eyebrowFor(tagline, drop.title)}</p>
            <h1 className="shop-product-name">{product.name}</h1>
            <p className="shop-product-price">{formatCents(product.priceCents)}</p>
            {product.run ? (
              <p className="shop-product-run">
                Limited run
                {drop.phase !== "upcoming" && product.run.left === 0 ? " · sold out" : ""}
              </p>
            ) : null}
            {product.description ? <p className="shop-product-desc">{product.description}</p> : null}
            <BuyBox
              variants={product.variants.map((v) => ({ id: v.id, label: v.label, available: v.available, heldOnly: v.heldOnly }))}
              canBuy={canBuy}
              closedLabel={closedLabel(drop)}
              testMode={testModeCheckout()}
              initialQty={Number.isFinite(initialQty) ? initialQty : 1}
            />
            {!canBuy || product.soldOut ? <NotifyForm
                dropSlug={drop.slug}
                productSlug={product.slug}
                soldOut={product.soldOut}
                sizes={product.variants.length > 1 ? product.variants.map((v) => v.label) : []}
              /> : null}
            <p className="shop-product-ship">
              Ships in the US{drop.shippingCents ? `, ${formatCents(drop.shippingCents)} flat` : ", free"}
              {drop.shipsBy ? `, by ${formatShipsBy(drop.shipsBy)}` : ""}. Secure checkout with Stripe.
            </p>
            {drop.policy ? <p className="shop-product-policy">{drop.policy}</p> : null}
          </div>
        </div>
      </div>
    </section>
  );
}
