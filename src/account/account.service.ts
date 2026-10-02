import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { StripeService } from '../stripe/stripe.service';

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly stripeService: StripeService,
  ) {}

  /**
   * Permanently removes the coach. Every table referencing auth.users is
   * ON DELETE CASCADE, so deleting the auth user removes all of their data.
   * The Stripe subscription is cancelled first so billing stops with it.
   */
  async deleteAccount(userId: string) {
    const client = this.supabaseService.getClient();

    const { data: sub, error: subError } = await client
      .from('subscriptions')
      .select('stripe_subscription_id, status')
      .eq('user_id', userId)
      .maybeSingle();
    if (subError) throw subError;

    const subscriptionId = sub?.stripe_subscription_id as string | null;
    if (subscriptionId && sub?.status !== 'canceled') {
      try {
        await this.stripeService.client.subscriptions.cancel(subscriptionId);
      } catch (err) {
        // Already gone on Stripe's side is fine; anything else must not leave
        // a deleted account that is still being charged.
        const code = (err as { code?: string }).code;
        if (code !== 'resource_missing') throw err;
      }
    }

    const { error } = await client.auth.admin.deleteUser(userId);
    if (error) throw error;

    this.logger.log(`Deleted account ${userId}`);
    return { deleted: true as const };
  }
}
