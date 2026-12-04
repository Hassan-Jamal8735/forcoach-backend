import type { SupabaseService } from '../supabase/supabase.service';
import type { ApplePlan, AppleStatus } from './apple-store.service';

export type AppleSubscriptionRow = {
  original_transaction_id: string;
  user_id: string;
  product_id: string;
  plan: ApplePlan;
  status: AppleStatus;
  environment: 'Production' | 'Sandbox';
  expires_at: string;
  auto_renew: boolean;
};

const GRANTING: AppleStatus[] = ['trialing', 'active', 'grace'];

// A renewal can reach us a little after the period ends. The refresh job
// settles the real status well within this window.
const RENEWAL_LEEWAY_MS = 2 * 60 * 60 * 1000;

export function appleGrantsAccess(row: {
  status: AppleStatus;
  expires_at: string;
}): boolean {
  return (
    GRANTING.includes(row.status) &&
    new Date(row.expires_at).getTime() + RENEWAL_LEEWAY_MS > Date.now()
  );
}

/** Apple is, or may still be, charging for this plan. */
export function appleMayCharge(row: AppleSubscriptionRow): boolean {
  return appleGrantsAccess(row) || row.status === 'past_due';
}

/** The coach's most relevant Apple subscription: a live one, else the latest. */
export async function getAppleSubscription(
  client: ReturnType<SupabaseService['getClient']>,
  userId: string,
): Promise<AppleSubscriptionRow | null> {
  const { data, error } = await client
    .from('apple_subscriptions')
    .select('*')
    .eq('user_id', userId)
    .order('expires_at', { ascending: false });
  if (error) throw error;
  const rows = (data ?? []) as AppleSubscriptionRow[];
  return rows.find(appleGrantsAccess) ?? rows[0] ?? null;
}
