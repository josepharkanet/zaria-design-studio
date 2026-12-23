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
//   Delivery attempted  fulfillmentEventCreate(ATTEMPTED_DELIVERY)  "Shipping update"
//   Delayed             fulfillmentEventCreate(DELAYED)             "Shipping update"
//   Delivered           fulfillmentEventCreate(DELIVERED)           "Delivered"
//   Cancelled           orderCancel(notifyCustomer:true)            "Order cancelled"
//   Refunded            refundCreate(notify:true)                   "Refund notification"
//
// The matching template must be switched on in Settings > Notifications. Shopify leaves
// "Out for delivery" and "Delivered" ON by default, but a theme or an app can turn them
// off, so if a status reports sent and no mail arrives, look there before looking here.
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
    label: 'Delivery attempted', kind: 'event', event: 'ATTEMPTED_DELIVERY', needs: 'fulfilled',
    note: 'Nobody answered. The customer is asked to arrange a second attempt.',
  },
  delayed: {
    label: 'Delayed', kind: 'event', event: 'DELAYED', needs: 'fulfilled',
    note: 'Held up. Tells the customer before they chase it.',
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
      fulfillments(first:10){ id status }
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

// Put the order into `key` and let Shopify email the customer.
// Returns { ok, emailed, error, needsScope }. Never throws: a failed status must leave
// the board usable, and the operator needs the reason in words.
export async function setStatus(orderId, key, opts = {}) {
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
