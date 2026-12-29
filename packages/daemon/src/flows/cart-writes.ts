import { RfError, type Capture, type ParseResult } from "@rainforest/core";
import type { PageContext } from "@rainforest/browser";
import { parseCart, type CartItem, type CartPage } from "@rainforest/parsers";
import { guardedClick } from "./click-guard.ts";
import {
  AMAZON,
  clearCaptureCache,
  readBack,
  readPage,
  runWithBudget,
  settle,
  type Flow,
  type FlowContext,
} from "./common.ts";

/** Compact cart state used for before/after comparison in every cart write. */
export interface CartState {
  active: {
    item_id: string;
    asin: string | null;
    title: string | null;
    quantity: number | null;
    price: number | null;
  }[];
  saved: { item_id: string; asin: string | null; title: string | null; price: number | null }[];
  subtotal: number | null;
}

export function cartState(cart: CartPage): CartState {
  return {
    active: cart.active_items.map((i) => ({
      item_id: i.item_id,
      asin: i.asin,
      title: i.title,
      quantity: i.quantity,
      price: i.price?.amount ?? null,
    })),
    saved: cart.saved_items.map((i) => ({
      item_id: i.item_id,
      asin: i.asin,
      title: i.title,
      price: i.price?.amount ?? null,
    })),
    subtotal: cart.subtotal?.amount ?? null,
  };
}

export async function loadCart(page: PageContext): Promise<CartPage> {
  forgetOpenCart();
  const { result } = await readPage(
    page,
    `${AMAZON}/gp/cart/view.html`,
    "cart",
    "cart",
    parseCart,
    { settleMs: 1500 },
  );
  noteCartLoaded(page);
  return result.data;
}

/**
 * The cart page the tab was left on. The first page load after a change, whatever the
 * page, is where most of Amazon's checks come up, so cart changes that follow each other
 * work on the page that is already open and make no load in between.
 */
let openCart: { url: string; loadedAt: number; changed: boolean } | null = null;
/** An open cart page older than this is loaded again: it may have changed elsewhere. */
const OPEN_CART_MS = 5 * 60_000;

/** Call after the cart was loaded: the next cart change may use the page as it stands. */
export function noteCartLoaded(page: PageContext): void {
  openCart = { url: page.page.url(), loadedAt: Date.now(), changed: false };
}

export function forgetOpenCart(): void {
  openCart = null;
}

/** Read the cart page the tab still shows, without loading anything. Null: load it. */
async function readOpenCart(
  page: PageContext,
): Promise<{ cart: ParseResult<CartPage>; capture: Capture } | null> {
  if (!openCart || page.page.url() !== openCart.url) return null;
  if (Date.now() - openCart.loadedAt > OPEN_CART_MS) return null;
  try {
    const capture = await page.capture("cart");
    return { cart: parseCart(capture), capture };
  } catch {
    return null;
  }
}

/**
 * For get_cart: the open page, when a change made here is the last thing that happened to
 * it. Only once: whoever asks again expects that something else may have changed it.
 */
export async function takeChangedCart(
  page: PageContext,
): Promise<{ result: ParseResult<CartPage>; capture: Capture } | null> {
  if (!openCart?.changed) return null;
  openCart.changed = false;
  const open = await readOpenCart(page);
  if (!open) return null;
  page.note("the cart is still open after the last change; it was not loaded again");
  return { result: open.cart, capture: open.capture };
}

/** The cart to act on: the open page when it `serves` this change, else a new load. */
async function cartForChange(
  page: PageContext,
  serves: (cart: CartPage) => boolean,
): Promise<CartPage> {
  const open = await readOpenCart(page);
  if (open && serves(open.cart.data)) {
    page.note("the cart is already open; it was not loaded again");
    return open.cart.data;
  }
  return await loadCart(page);
}

/** Run a change; when it fails, the open page is not trusted for the next one. */
async function changingCart<T>(page: PageContext, work: () => Promise<T>): Promise<T> {
  try {
    const result = await work();
    if (openCart && page.page.url() === openCart.url) openCart.changed = true;
    return result;
  } catch (error) {
    forgetOpenCart();
    throw error;
  }
}

/** The cart count in the page header. Null when it shows no plain number ("99+"). */
async function headerCount(page: PageContext): Promise<number | null> {
  const text = await page.page
    .locator("#nav-cart-count")
    .first()
    .textContent({ timeout: 1000 })
    .catch(() => null);
  return /^\d{1,4}$/.test(text?.trim() ?? "") ? Number(text) : null;
}

/** How often the page is looked at before the cart is loaded again, and how far apart. */
const LOOKS = 2;
const LOOK_GAP_MS = 1500;

/**
 * The cart after a click on the cart page. The page updates itself in place, so it is read
 * as it stands first, which loads nothing: the load right after a change is where most of
 * Amazon's checks came up. Only when the page does not show the change that was meant is
 * the cart loaded again, and that load then decides.
 */
async function cartAfter(
  page: PageContext,
  done: (after: CartPage) => boolean,
  countWas?: number | null,
): Promise<{ after: CartPage; verified_by: "page" | "cart" }> {
  for (let look = 0; look < LOOKS; look++) {
    if (look > 0) await settle(LOOK_GAP_MS);
    const capture = await readBack(() => page.capture("cart"));
    let shown: CartPage | null = null;
    try {
      shown = parseCart(capture).data;
    } catch {
      // A page in the middle of an update may not parse; look again, or load it.
    }
    // The line can be marked as gone before the site has confirmed it; the count in the
    // page header moves with the answer. When the change moves the count, both must agree.
    const confirmed =
      countWas === undefined ||
      (countWas !== null && ![null, countWas].includes(await headerCount(page)));
    if (shown && done(shown) && confirmed) {
      page.note("the page shows the change; the cart was not loaded again");
      return { after: shown, verified_by: "page" };
    }
  }
  page.note("the page does not show the change; loading the cart");
  return { after: await readBack(() => loadCart(page)), verified_by: "cart" };
}

function find(cart: CartPage, itemId: string, list: "active" | "saved"): CartItem {
  const items = list === "active" ? cart.active_items : cart.saved_items;
  const item = items.find((i) => i.item_id === itemId);
  if (!item) {
    const elsewhere = (list === "active" ? cart.saved_items : cart.active_items).some(
      (i) => i.item_id === itemId,
    );
    throw new RfError(
      "not_found",
      elsewhere
        ? `that item is in the ${list === "active" ? "Saved for later" : "active cart"} section`
        : "no such item in the cart",
      {
        details: { state: cartState(cart) },
      },
    );
  }
  return item;
}

const ITEM_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * One cart-line action: read, click the line's own control, look at the result, compare.
 * `verify` decides whether the observed after-state matches the intent.
 */
async function lineAction(
  ctx: FlowContext,
  args: Record<string, unknown>,
  spec: {
    list: "active" | "saved";
    control: string;
    what: string;
    movesCount: boolean;
    verify: (before: CartPage, after: CartPage, item: CartItem) => boolean;
  },
): Promise<unknown> {
  const itemId = String(args.item_id);
  if (!ITEM_ID.test(itemId))
    throw new RfError("invalid_arguments", "item_id is not a cart item id from get_cart");
  return await runWithBudget(ctx, { cart: 2 }, (page) =>
    changingCart(page, async () => {
      const before = await cartForChange(page, (cart) =>
        (spec.list === "active" ? cart.active_items : cart.saved_items).some(
          (i) => i.item_id === itemId,
        ),
      );
      const item = find(before, itemId, spec.list);
      const name = `submit.${spec.control}.${itemId}`;
      // The page repeats some controls inside hidden layouts; only the visible one counts.
      const locator = page.page.locator(`input[name="${name}"]:visible`);
      // Only a change to the active cart moves the count.
      const countWas = spec.movesCount ? await headerCount(page) : undefined;
      clearCaptureCache();
      await guardedClick(page, locator, {
        what: spec.what,
        name: new RegExp(`^submit\\.${spec.control}\\.${itemId}$`),
      });
      await settle(2500);
      const { after, verified_by } = await cartAfter(
        page,
        (now) => spec.verify(before, now, item),
        countWas,
      );
      const result = {
        verified_by,
        before: cartState(before),
        after: cartState(after),
        item: { item_id: item.item_id, asin: item.asin, title: item.title },
      };
      if (!spec.verify(before, after, item)) {
        throw new RfError(
          "internal",
          `${spec.what} did not take effect; the observed cart state is attached`,
          { details: result },
        );
      }
      return { changed: true, ...result };
    }),
  );
}

const gone = (list: CartItem[], item: CartItem): boolean =>
  !list.some((i) => i.item_id === item.item_id);
const hasAsin = (list: CartItem[], item: CartItem): boolean =>
  list.some((i) => i.asin !== null && i.asin === item.asin);

export const removeFromCart: Flow = (args, ctx) =>
  lineAction(ctx, args, {
    list: "active",
    control: "delete-active",
    movesCount: true,
    what: "the cart line's Delete control",
    verify: (_b, after, item) =>
      gone(after.active_items, item) && !hasAsin(after.active_items, item),
  });

export const saveForLater: Flow = (args, ctx) =>
  lineAction(ctx, args, {
    list: "active",
    control: "save-for-later",
    movesCount: true,
    what: "the cart line's Save for later control",
    verify: (_b, after, item) =>
      !hasAsin(after.active_items, item) && hasAsin(after.saved_items, item),
  });

export const moveToCart: Flow = (args, ctx) =>
  lineAction(ctx, args, {
    list: "saved",
    control: "move-to-cart",
    movesCount: true,
    what: "the saved item's Move to cart control",
    verify: (_b, after, item) =>
      hasAsin(after.active_items, item) && !hasAsin(after.saved_items, item),
  });

export const deleteSavedItem: Flow = (args, ctx) =>
  lineAction(ctx, args, {
    list: "saved",
    control: "delete-saved",
    movesCount: false,
    what: "the saved item's Delete control",
    verify: (_b, after, item) => gone(after.saved_items, item) && !hasAsin(after.saved_items, item),
  });

/** The most quantity steps one call will click. */
export const MAX_QUANTITY_STEPS = 20;

/**
 * Change a cart line's quantity with the line's own stepper, one click per unit, then
 * check the cart. Never goes below 1 (the stepper's last decrement deletes the line;
 * use remove_from_cart for that).
 */
export const setCartQuantity: Flow = async (args, ctx) => {
  const itemId = String(args.item_id);
  const target = Number(args.quantity);
  if (!ITEM_ID.test(itemId))
    throw new RfError("invalid_arguments", "item_id is not a cart item id from get_cart");
  if (!Number.isInteger(target) || target < 1)
    throw new RfError("invalid_arguments", "quantity must be a whole number of at least 1");
  return await runWithBudget(ctx, { cart: 2 }, (page) =>
    changingCart(page, async () => {
      // A page that already shows the wanted quantity cannot prove that nothing is to be done.
      const before = await cartForChange(page, (cart) =>
        cart.active_items.some((i) => i.item_id === itemId && (i.quantity ?? 1) !== target),
      );
      const item = find(before, itemId, "active");
      const current = item.quantity ?? 1;
      const steps = target - current;
      const describe = { item_id: item.item_id, asin: item.asin, title: item.title };
      if (steps === 0) {
        return {
          changed: false,
          before: cartState(before),
          after: cartState(before),
          item: describe,
        };
      }
      if (Math.abs(steps) > MAX_QUANTITY_STEPS) {
        throw new RfError(
          "invalid_arguments",
          `the quantity can change by at most ${MAX_QUANTITY_STEPS} per call (it is ${current} now)`,
        );
      }
      const up = steps > 0;
      const line = `#sc-active-cart span.sc-action-quantity[data-itemid="${itemId}"]`;
      const button = page.page.locator(
        `${line} button[data-action="${up ? "a-stepper-increment" : "a-stepper-decrement"}"]:visible`,
      );
      clearCaptureCache();
      // `known` is the quantity the cart is known to show. A step counts when the line records
      // the new value; when it does not, the cart is read again and the loop goes on only if
      // that read shows progress. It never clicks again blind.
      let known = current;
      for (let clicks = 0; known !== target && clicks < MAX_QUANTITY_STEPS; clicks++) {
        await guardedClick(page, button, {
          what: up
            ? "the line's increase-quantity control"
            : "the line's decrease-quantity control",
          label: up ? /\bIncrease quantity by one\b/i : /\bDecrease quantity by one\b/i,
        });
        // The stepper records the applied value on the line; wait for it before the next click.
        const wanted = String(known + (up ? 1 : -1));
        const applied = await page.page
          .waitForFunction(
            ([selector, value]) => {
              const doc = (
                globalThis as unknown as {
                  document: {
                    querySelector(s: string): { getAttribute(n: string): string | null } | null;
                  };
                }
              ).document;
              return (
                doc.querySelector(selector as string)?.getAttribute("data-old-value") === value
              );
            },
            [line, wanted] as const,
            { timeout: 8000 },
          )
          .then(
            () => true,
            () => false,
          );
        if (applied) {
          known += up ? 1 : -1;
          await settle(900);
          continue;
        }
        const seen = (await readBack(() => loadCart(page))).active_items.find(
          (i) => i.item_id === itemId,
        )?.quantity;
        if (typeof seen !== "number" || seen === known) break;
        known = seen;
        clearCaptureCache();
      }
      await settle(1500);
      const quantityIn = (cart: CartPage): number | null =>
        cart.active_items.find((i) => i.item_id === itemId)?.quantity ?? null;
      const { after, verified_by } = await cartAfter(page, (cart) => quantityIn(cart) === target);
      const now = quantityIn(after);
      const result = {
        verified_by,
        before: cartState(before),
        after: cartState(after),
        item: describe,
      };
      if (now !== target) {
        throw new RfError(
          "internal",
          `the quantity is ${now ?? "unknown"} after the change, not ${target}; the observed cart state is attached`,
          { details: result },
        );
      }
      return { changed: true, ...result };
    }),
  );
};
