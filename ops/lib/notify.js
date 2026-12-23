// Every stage of an order the customer is told about, and the one call that tells them.
//
// The point of this module is that nobody should open the Shopify admin to keep a
// customer informed. Press a status here and the customer is emailed.
//
// WHY SHOPIFY SENDS THE EMAIL AND NOT US
// We hold no mail credentials and no sending domain, and a second sender would arrive
// unbranded, unsigned and in a spam folder. Shopify already owns zaria.ae's notification
// templates, which the client has had branded, and its deliverability. So every status
// here is expressed as the Shopify write that makes Shopify send its own notification:
//
//   Dispatched          fulfillmentCreate(notifyCustomer:true)      "Shipping confirmation"
//   Out for delivery    fulfillmentEventCreate(OUT_FOR_DELIVERY)    "Out for delivery"
//   Delivery attempted  fulfillmentEventCreate(ATTEMPTED_DELIVERY)  NO email of its own
//   Delayed             fulfillmentEventCreate(DELAYED)             NO email of its own
//      ...so both are followed by fulfillmentTrackingInfoUpdate(notifyCustomer:true) with the
//      tracking it already has, which sends the general "Shipping update". It carries the
//      tracking link and not the reason; the reason would have to go in that template.
//   Delivered           fulfillmentEventCreate(DELIVERED)           "Delivered"
//   Cancelled           orderCancel(notifyCustomer:true)            "Order cancelled"
//   Refunded            refundCreate(notify:true)                   "Refund notification"
//
// The matching template must be switched on in Settings > Notifications. Shopify leaves
// "Out for delivery" and "Delivered" ON by default, but a theme or an app can turn them
// off, so if a status reports sent and no mail arrives, look there before looking here.
//
// "EMAILED" IS READ BACK, NEVER ASSUMED. It used to mean only that the order had an address,
// and the board said "Customer emailed" for attempted and delayed when Shopify had sent
// nothing (found 2026-12-23 by testing on a real inbox). Shopify writes every email it sends
// on the order's timeline, so setStatus looks there and reports what it finds.
//
// SCOPES
// fulfillmentCreate works today. Everything else needs a scope the custom app does not
// yet hold: the delivery events need write_fulfillments, cancel and refund need
// write_orders. Rather than throw a wall of GraphQL at the operator, a refusal is caught
// and returned as needsScope, and the page says in words which box to tick.
//
// WHAT IS DELIBERATELY NOT HERE
// IN_TRANSIT. Shopify merchants report it closing the fulfillment, after which later
// events are rejected, and the customer has already been told the parcel is on its way by
// the dispatch email. Quiqup's "collected" therefore updates the board and sends nothing.

import { gql } from './shopify.js';

// kind: how the customer is told. event: the Shopify fulfillment-event status.
// after: which fulfilment state the order must be in for the status to make sense.
export const STATUSES = {
  dispatched: {
    label: 'Dispatched', kind: 'fulfil', needs: 'unfulfilled',
    note: 'Fulfils the order and sends the shipping confirmation, with tracking if a courier is booked.',
  },
  out_for_delivery: {
    label: 'Out for delivery', kind: 'event', event: 'OUT_FOR_DELIVERY', needs: 'fulfilled',
    note: 'The driver has the parcel and is on the way.',
  },
  attempted: {
    label: 'Delivery attempted', kind: 'event', event: 'ATTEMPTED_DELIVERY', needs: 'fulfilled', viaTracking: true,
    note: 'Nobody answered. Sends the general shipping update with the tracking link. It does not give the reason, so call the customer too.',
  },
  delayed: {
    label: 'Delayed', kind: 'event', event: 'DELAYED', needs: 'fulfilled', viaTracking: true,
    note: 'Held up. Sends the general shipping update with the tracking link. It does not give the reason, so call the customer too.',
  },
  delivered: {
    label: 'Delivered', kind: 'event', event: 'DELIVERED', needs: 'fulfilled',
    note: 'Handed over. Closes the order for the customer.',
  },
  cancelled: {
    label: 'Cancelled', kind: 'cancel', needs: 'open',
    note: 'Cancels in Shopify, restocks the fabric, and tells the customer.',
  },
  refunded: {
    label: 'Refunded', kind: 'refund', needs: 'paid',
    note: 'Refunds the full amount to the original payment method and tells the customer.',
  },
};

export const SCOPE_FOR = { event: 'write_fulfillments', cancel: 'write_orders', refund: 'write_orders' };

// A Shopify refusal reads as a GraphQL error, not a userError, so it arrives as a thrown
// string. Recognise it rather than showing the operator a raw API dump.
function deniedScope(err) {
  const s = String((err && err.message) || err || '');
  if (!/ACCESS_DENIED|Access denied/i.test(s)) return '';
  const m = s.match(/`(write_[a-z_]+)`/);
  return m ? m[1] : 'a wider API scope';
}

export function quiqupTrackUrl(awb) {
  return `https://track-parcel.quiqup.com/${encodeURIComponent(String(awb || ''))}`;
}

// Quiqup's own vocabulary, folded onto ours. Unknown states return null on purpose: a
// state we have never seen must update the board silently rather than guess at an email.
// `collected` maps to nothing — see the note on IN_TRANSIT at the top of this file.
const QUIQUP_MAP = [
  [/cancel/i, 'cancelled'],
  [/(^|_)delivered$|successfully_delivered/i, 'delivered'],
  [/deliver(ing|y_in_progress)|en_route_to_(dropoff|delivery)|out_for_delivery/i, 'out_for_delivery'],
  [/failed_delivery|delivery_failed|attempt/i, 'attempted'],
  [/delayed|on_hold/i, 'delayed'],
];
export function quiqupToStatus(state) {
  const s = String(state || '').trim();
  if (!s) return null;
  for (const [re, key] of QUIQUP_MAP) if (re.test(s)) return key;
  return null;
}

async function orderFacts(id) {
  const q = await gql(`query($id:ID!){ order(id:$id){
      email displayFulfillmentStatus displayFinancialStatus cancelledAt
      totalPriceSet{ shopMoney{ amount currencyCode } }
      fulfillments(first:10){ id status trackingInfo(first:1){ number company url } }
      fulfillmentOrders(first:20){ nodes{ id status } }
      transactions(first:10){ id kind status gateway amountSet{ shopMoney{ amount currencyCode } } }
    } }`, { id });
  return q.order || null;
}

// Which statuses may be offered for this order right now? Offering one Shopify would
// refuse is worse than not offering it: the operator presses it, sees an error, and stops
// trusting the board.
export function availableFor(o) {
  const ff = String(o.displayFulfillmentStatus || '').toUpperCase();
  const fin = String(o.displayFinancialStatus || '').toUpperCase();
  const cancelled = !!o.cancelledAt;
  const out = [];
  if (cancelled) return out;
  if (ff !== 'FULFILLED') out.push('dispatched');
  if (ff === 'FULFILLED' || ff === 'PARTIALLY_FULFILLED') out.push('out_for_delivery', 'attempted', 'delayed', 'delivered');
  if (ff !== 'FULFILLED') out.push('cancelled');
  if (fin === 'PAID' || fin === 'PARTIALLY_REFUNDED') out.push('refunded');
  return out;
}

// The order's timeline, newest first, as { n, message }. Event ids only ever grow, so "newer
// than the last one I saw" needs no clock and cannot be fooled by two clocks disagreeing.
async function timeline(orderId) {
  const q = await gql(`query($id:ID!){ order(id:$id){ events(first:15, sortKey:CREATED_AT, reverse:true){ nodes{ id message } } } }`, { id: orderId });
  return (q.order?.events?.nodes || []).map((e) => ({ n: Number(String(e.id).split('/').pop()) || 0, message: String(e.message || '') }));
}

// Did Shopify log an email to the customer after event `since`? It is written within a second
// or two of the change, and a cancellation runs as a job, so ask a few times before saying no.
async function emailLogged(orderId, since) {
  for (let i = 0; i < 9; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const t = await timeline(orderId);
    if (t.some((e) => e.n > since && /\bsent an? [^.]*\bemail\b/i.test(e.message))) return true;
  }
  return false;
}

// Put the order into `key` and let Shopify email the customer.
// Returns { ok, emailed, why, error, needsScope }. `emailed` is true only when Shopify's own
// timeline shows the email; otherwise `why` says so in words. Never throws: a failed status
// must leave the board usable, and the operator needs the reason in words.
export async function setStatus(orderId, key, opts = {}) {
  let since = null;
  try { since = Math.max(0, ...(await timeline(orderId)).map((e) => e.n)); } catch { /* reported below */ }
  const out = await applyStatus(orderId, key, opts);
  if (!out.ok || !out.emailed) return out.ok && !out.why ? { ...out, why: 'No email address on file, so nothing was sent.' } : out;
  let sent = false;
  try { sent = since !== null && await emailLogged(orderId, since); } catch { sent = false; }
  return sent ? out : { ...out, emailed: false, why: 'Status saved, but Shopify shows no email sent. Please contact the customer.' };
}

async function applyStatus(orderId, key, opts = {}) {
  const def = STATUSES[key];
  if (!def) return { ok: false, error: `unknown status "${key}"` };
  const o = await orderFacts(orderId);
  if (!o) return { ok: false, error: 'order not found' };
  const canEmail = !!o.email;

  try {
    if (def.kind === 'fulfil') {
      const fos = (o.fulfillmentOrders?.nodes || []).filter((f) => f.status === 'OPEN' || f.status === 'IN_PROGRESS');
      if (!fos.length) return { ok: false, error: 'nothing left to fulfil (the order may already be dispatched)' };
      const awb = opts.awb || '';
      const input = {
        notifyCustomer: canEmail,
        ...(awb ? { trackingInfo: { number: String(awb), company: 'Quiqup', url: quiqupTrackUrl(awb) } } : {}),
        lineItemsByFulfillmentOrder: fos.map((f) => ({ fulfillmentOrderId: f.id })),
      };
      const m = await gql(`mutation($f:FulfillmentInput!){ fulfillmentCreate(fulfillment:$f){ fulfillment{ id } userErrors{ message } } }`, { f: input });
      const e = m.fulfillmentCreate?.userErrors || [];
      if (e.length) return { ok: false, error: e.map((x) => x.message).join('; ') };
      return { ok: true, emailed: canEmail };
    }

    if (def.kind === 'event') {
      const ful = (o.fulfillments || []).find((f) => String(f.status).toUpperCase() === 'SUCCESS') || (o.fulfillments || [])[0];
      if (!ful) return { ok: false, error: 'the order has no fulfilment yet, so there is nothing to track. Dispatch it first.' };
      const ev = { fulfillmentId: ful.id, status: def.event, ...(opts.message ? { message: String(opts.message).slice(0, 240) } : {}) };
      const m = await gql(`mutation($e:FulfillmentEventInput!){ fulfillmentEventCreate(fulfillmentEvent:$e){ fulfillmentEvent{ id status } userErrors{ message } } }`, { e: ev });
      const e = m.fulfillmentEventCreate?.userErrors || [];
      if (e.length) return { ok: false, error: e.map((x) => x.message).join('; ') };
      if (def.viaTracking && canEmail) {
        // The status is already saved, so nothing past this point may report it as failed.
        const t = (ful.trackingInfo || [])[0];
        if (!t || !t.number) return { ok: true, emailed: false, why: 'Status saved, but no email: this order has no tracking number. Please contact the customer.' };
        try {
          const u = await gql(`mutation($id:ID!,$t:FulfillmentTrackingInput!){ fulfillmentTrackingInfoUpdate(fulfillmentId:$id, trackingInfoInput:$t, notifyCustomer:true){ fulfillment{ id } userErrors{ message } } }`,
            { id: ful.id, t: { number: t.number, ...(t.company ? { company: t.company } : {}), ...(t.url ? { url: t.url } : {}) } });
          const ue = u.fulfillmentTrackingInfoUpdate?.userErrors || [];
          if (ue.length) return { ok: true, emailed: false, why: 'Status saved, but the email failed: ' + ue.map((x) => x.message).join('; ') };
        } catch (err) { return { ok: true, emailed: false, why: 'Status saved, but the email failed: ' + String((err && err.message) || err).slice(0, 160) }; }
      }
      return { ok: true, emailed: canEmail };
    }

    if (def.kind === 'cancel') {
      const m = await gql(`mutation($id:ID!,$reason:OrderCancelReason!,$refund:Boolean!,$restock:Boolean!,$notify:Boolean){
          orderCancel(orderId:$id, reason:$reason, refund:$refund, restock:$restock, notifyCustomer:$notify){
            job{ id } orderCancelUserErrors{ message } } }`,
        { id: orderId, reason: String(opts.reason || 'OTHER').toUpperCase(), refund: opts.refund !== false, restock: opts.restock !== false, notify: canEmail });
      const e = m.orderCancel?.orderCancelUserErrors || [];
      if (e.length) return { ok: false, error: e.map((x) => x.message).join('; ') };
      return { ok: true, emailed: canEmail };
    }

    if (def.kind === 'refund') {
      // Full refund to the card that paid. A partial refund is a different decision and
      // belongs to whoever is looking at the order, so it is not offered here.
      const sale = (o.transactions || []).find((t) => /SALE|CAPTURE/i.test(t.kind || '') && /SUCCESS/i.test(t.status || ''));
      if (!sale) return { ok: false, error: 'no captured payment found to refund' };
      const money = sale.amountSet?.shopMoney || o.totalPriceSet?.shopMoney;
      const m = await gql(`mutation($in:RefundInput!){ refundCreate(input:$in){ refund{ id } userErrors{ message } } }`, {
        in: {
          orderId, notify: canEmail,
          note: String(opts.reason || 'Refunded from the Zaria dispatch board').slice(0, 240),
          transactions: [{ orderId, gateway: sale.gateway, kind: 'REFUND', parentId: sale.id, amount: money.amount }],
        },
      });
      const e = m.refundCreate?.userErrors || [];
      if (e.length) return { ok: false, error: e.map((x) => x.message).join('; ') };
      return { ok: true, emailed: canEmail };
    }
  } catch (err) {
    const scope = deniedScope(err);
    if (scope) return { ok: false, needsScope: scope, error: `Shopify refused this: the app needs the ${scope} scope. Add it in Settings > Apps and sales channels > Develop apps > the Zaria app > Configuration > Admin API scopes, then reinstall the app.` };
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
  return { ok: false, error: 'unhandled status kind' };
}
