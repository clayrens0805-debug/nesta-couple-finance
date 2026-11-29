export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { getAuthenticatedUserFromRequest, getSupabaseAdmin } from '@/lib/supabase-admin';
import {
  canManageCoupleSubscription,
  DEFAULT_PLAN_CATALOG,
  type PlanCatalogItem,
  type PlanId,
  resolveCheckoutPricing,
} from '@/lib/subscription-engine';

export async function POST(req: Request) {
  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: 'Server subscription service not configured.' }, { status: 503 });
  }

  const user = await getAuthenticatedUserFromRequest(req, admin);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const planId = String(body.planId || '');
  const coupleSpaceId = String(body.coupleSpaceId || '');
  const gatewayProvider = 'mayar';

  if (!coupleSpaceId) {
    return NextResponse.json({ error: 'coupleSpaceId is required.' }, { status: 400 });
  }

  const { data: space, error: spaceErr } = await admin
    .from('nesta_spaces')
    .select('id, owner_id, partner_id, plan')
    .eq('id', coupleSpaceId)
    .single();

  if (spaceErr || !space) {
    return NextResponse.json({ error: 'Couple Space not found.' }, { status: 404 });
  }
  if (!canManageCoupleSubscription(space, user.id)) {
    return NextResponse.json({ error: 'Forbidden: not a member of this Couple Space.' }, { status: 403 });
  }

  const { data: existingSub } = await admin
    .from('couple_subscriptions')
    .select('*')
    .eq('couple_space_id', coupleSpaceId)
    .in('status', ['active', 'past_due'])
    .maybeSingle();

  const catalog: Record<PlanId, PlanCatalogItem> = { ...DEFAULT_PLAN_CATALOG };
  const { data: dbPlans } = await admin.from('subscription_plans').select('*');
  if (dbPlans && dbPlans.length > 0) {
    for (const p of dbPlans) {
      if (p.id in catalog) {
        catalog[p.id as PlanId] = {
          id: p.id as PlanId,
          name: p.name,
          billingCycle: p.billing_cycle,
          normalPriceIdr: p.normal_price_idr,
          promoPriceIdr: p.promo_price_idr,
          promoActive: p.promo_active,
        };
      }
    }
  }

  let quote;
  try {
    quote = resolveCheckoutPricing(
      planId,
      catalog,
      existingSub
        ? {
            id: existingSub.id,
            coupleSpaceId: existingSub.couple_space_id,
            planId: existingSub.plan_id,
            billingCycle: existingSub.billing_cycle,
            status: existingSub.status,
            initialPriceIdr: existingSub.initial_price_idr,
            renewalPriceIdr: existingSub.renewal_price_idr,
            promoApplied: existingSub.promo_applied,
            grandfatheredPricing: existingSub.grandfathered_pricing,
            grandfatheredLostAt: existingSub.grandfathered_lost_at,
            startedAt: existingSub.started_at,
            currentPeriodStart: existingSub.current_period_start,
            currentPeriodEnd: existingSub.current_period_end,
            canceledAt: existingSub.canceled_at,
            cancelAtPeriodEnd: existingSub.cancel_at_period_end,
            managedByUserId: existingSub.managed_by_user_id,
          }
        : null
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'CHECKOUT_ERROR';
    if (msg === 'DUPLICATE_ACTIVE_SUBSCRIPTION') {
      return NextResponse.json(
        { error: 'This Couple Space already has an active NESTA Closer subscription.' },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: 'Invalid plan selected.' }, { status: 400 });
  }

  const orderId = `NESTA-${coupleSpaceId.slice(0, 8)}-${Date.now()}`;
  const { data: subRow, error: subErr } = await admin
    .from('couple_subscriptions')
    .insert({
      couple_space_id: coupleSpaceId,
      plan_id: quote.planId,
      billing_cycle: quote.billingCycle,
      status: 'pending',
      initial_price_idr: quote.amountIdr,
      renewal_price_idr: quote.renewalPriceIdr,
      promo_applied: quote.promoApplied,
      grandfathered_pricing: false,
      managed_by_user_id: user.id,
    })
    .select('id')
    .single();

  if (subErr || !subRow) {
    return NextResponse.json({ error: 'Failed to create pending subscription.' }, { status: 500 });
  }

  const { data: txRow, error: txErr } = await admin
    .from('subscription_transactions')
    .insert({
      subscription_id: subRow.id,
      couple_space_id: coupleSpaceId,
      user_id: user.id,
      plan_id: quote.planId,
      billing_cycle: quote.billingCycle,
      transaction_type: 'initial',
      amount_idr: quote.amountIdr,
      promo_applied: quote.promoApplied,
      grandfathered_applied: false,
      status: 'pending',
      gateway_provider: gatewayProvider,
      gateway_order_id: orderId,
    })
    .select('id')
    .single();

  if (txErr || !txRow) {
    return NextResponse.json({ error: 'Failed to create transaction snapshot.' }, { status: 500 });
  }

  const mayarApiKey = (process.env.MAYAR_API_KEY || '').trim();
  const mayarBase = (process.env.MAYAR_API_BASE || 'https://api.mayar.id/hl/v1').replace(/\/+$/, '');
  const origin = req.headers.get('origin') || 'https://nesta-couple-finance.vercel.app';
  let paymentUrl: string | null = null;
  let mayarPaymentId: string | null = null;

  if (mayarApiKey) {
    const customerName =
      (user.user_metadata?.full_name as string) ||
      (user.email ? user.email.split('@')[0] : 'NESTA User');
    const customerMobile = String(user.user_metadata?.phone || body.mobile || '081234567890');
    const expiredAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const mayarRes = await fetch(`${mayarBase}/payment/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mayarApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: customerName,
        email: user.email || 'user@nesta.id',
        amount: quote.amountIdr,
        mobile: customerMobile,
        redirectURL: `${origin}/?payment=success&order=${encodeURIComponent(orderId)}`,
        description: `NESTA Closer (${quote.billingCycle}) [${orderId}]`,
        expiredAt,
      }),
    });

    const mayarJson = await mayarRes.json().catch(() => ({}));
    if (!mayarRes.ok || !mayarJson?.data?.link) {
      return NextResponse.json(
        { error: mayarJson?.messages || 'Failed to create Mayar payment link.' },
        { status: 502 }
      );
    }

    paymentUrl = String(mayarJson.data.link);
    mayarPaymentId = String(mayarJson.data.transactionId || mayarJson.data.id || '');
    if (mayarPaymentId) {
      await admin
        .from('subscription_transactions')
        .update({ gateway_event_id: mayarPaymentId })
        .eq('id', txRow.id);
    }
  }

  return NextResponse.json({
    orderId,
    subscriptionId: subRow.id,
    coupleSpaceId,
    planId: quote.planId,
    billingCycle: quote.billingCycle,
    amountIdr: quote.amountIdr,
    paymentUrl,
    mayarPaymentId,
    status: paymentUrl ? 'ready_for_payment' : 'pending_mayar_api_key',
  });
}
