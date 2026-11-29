export const dynamic = 'force-dynamic';

import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { computeNextPeriodEnd } from '@/lib/subscription-engine';
import { restorePayloadOnUpgrade, type SpacePayload } from '@/lib/downgrade-engine';

function verifyHmacSignature(rawBody: string, signatureHeader: string, secret: string): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json({ error: 'Server subscription service not configured.' }, { status: 503 });
  }

  const rawBody = await req.text();
  const webhookSecret = (process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
  const mayarToken = (process.env.MAYAR_WEBHOOK_TOKEN || '').trim();

  const url = new URL(req.url);
  const queryToken = url.searchParams.get('token') || '';
  const headerToken = req.headers.get('x-callback-token') || req.headers.get('x-mayar-token') || '';
  const sig = req.headers.get('x-nesta-signature') || '';

  const tokenOk = Boolean(mayarToken && (headerToken === mayarToken || queryToken === mayarToken));
  const hmacOk = verifyHmacSignature(rawBody, sig, webhookSecret);

  if ((mayarToken || webhookSecret) && !tokenOk && !hmacOk) {
    return NextResponse.json({ error: 'Invalid webhook token or signature' }, { status: 401 });
  }

  const event = JSON.parse(rawBody || '{}');
  const eventName = String(event.event || event.type || '').toLowerCase();
  const data = (event.data || event) as Record<string, unknown>;

  // Ignore non-payment events from Mayar safely
  if (eventName && eventName !== 'payment.received' && eventName !== 'payment.succeeded' && eventName !== 'renewal.succeeded') {
    return NextResponse.json({ ok: true, ignored: eventName });
  }

  // Mayar sends status: true or 'SUCCESS' / 'PAID'
  if (data.status === false || String(data.status || '').toLowerCase() === 'failed') {
    return NextResponse.json({ ok: true, ignoredStatus: data.status });
  }

  const desc = String(data.productDescription || data.description || '');
  const orderMatch = desc.match(/\[(NESTA-[^\]]+)\]/);
  const gatewayOrderId = String(event.orderId || data.orderId || (orderMatch ? orderMatch[1] : '') || '');
  const mayarTxId = String(data.transactionId || data.id || event.eventId || '');
  const paidAmountIdr = Number(data.amount || event.amountIdr || 0);

  let tx: Record<string, unknown> | null = null;
  if (gatewayOrderId) {
    const { data: byOrder } = await admin
      .from('subscription_transactions')
      .select('*')
      .eq('gateway_order_id', gatewayOrderId)
      .maybeSingle();
    tx = (byOrder as Record<string, unknown>) || null;
  }
  if (!tx && mayarTxId) {
    const { data: byEvent } = await admin
      .from('subscription_transactions')
      .select('*')
      .eq('gateway_event_id', mayarTxId)
      .maybeSingle();
    tx = (byEvent as Record<string, unknown>) || null;
  }

  if (!tx) {
    return NextResponse.json({ error: 'Transaction not found' }, { status: 404 });
  }

  if (tx.status === 'paid') {
    return NextResponse.json({ ok: true, idempotent: true });
  }

  if (paidAmountIdr > 0 && paidAmountIdr < Number(tx.amount_idr || 0)) {
    return NextResponse.json(
      { error: `Amount mismatch: expected ${tx.amount_idr}, got ${paidAmountIdr}` },
      { status: 400 }
    );
  }

  const { data: sub } = await admin
    .from('couple_subscriptions')
    .select('*')
    .eq('id', String(tx.subscription_id))
    .single();

  if (!sub) {
    return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });
  }

  const nowIso = new Date().toISOString();
  const periodEnd = computeNextPeriodEnd(nowIso, sub.billing_cycle);

  await admin
    .from('subscription_transactions')
    .update({
      status: 'paid',
      gateway_event_id: mayarTxId || String(tx.gateway_event_id || ''),
      paid_at: nowIso,
    })
    .eq('id', String(tx.id));

  await admin
    .from('couple_subscriptions')
    .update({
      status: 'active',
      started_at: sub.started_at || nowIso,
      current_period_start: nowIso,
      current_period_end: periodEnd,
      updated_at: nowIso,
    })
    .eq('id', sub.id);

  const { data: spaceRow } = await admin
    .from('nesta_spaces')
    .select('owner_id, partner_id, data')
    .eq('id', sub.couple_space_id)
    .single();

  const restoredData = spaceRow?.data
    ? restorePayloadOnUpgrade(spaceRow.data as SpacePayload)
    : undefined;

  await admin
    .from('nesta_spaces')
    .update({
      plan: 'premium',
      active_subscription_id: sub.id,
      downgrade_review_required: false,
      ...(restoredData ? { data: restoredData } : {}),
      updated_at: nowIso,
    })
    .eq('id', sub.couple_space_id);

  // Sync user_metadata.plan for both partners
  const uids = [spaceRow?.owner_id, spaceRow?.partner_id].filter(Boolean) as string[];
  for (const uid of uids) {
    try {
      const { data: uRes } = await admin.auth.admin.getUserById(uid);
      if (uRes?.user) {
        await admin.auth.admin.updateUserById(uid, {
          user_metadata: { ...(uRes.user.user_metadata || {}), plan: 'premium' },
        });
      }
    } catch {}
  }

  return NextResponse.json({
    ok: true,
    coupleSpaceId: sub.couple_space_id,
    subscriptionId: sub.id,
    periodEnd,
  });
}
