import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SupabaseService } from '../supabase/supabase.service';
import { AppleStoreService } from './apple-store.service';
import type {
  AppleEnvironment,
  AppleSubscriptionState,
} from './apple-store.service';
import {
  appleGrantsAccess,
  appleMayCharge,
  getAppleSubscription,
} from './apple-access';

// Stripe states in which Stripe may still charge the coach.
const LIVE_STRIPE = ['active', 'trialing', 'past_due'];

const OTHER_ACCOUNT =
  'This App Store subscription belongs to another FORCOACH account.';

@Injectable()
export class AppleBillingService {
  private readonly logger = new Logger(AppleBillingService.name);
  private refreshing = false;

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly appleStore: AppleStoreService,
  ) {}

  /** Called just before Apple's purchase sheet, so nobody pays twice. */
  async preparePurchase(userId: string) {
    if (!this.appleStore.isConfigured()) {
      throw new ServiceUnavailableException(
        'App Store purchases are not available yet.',
      );
    }
    const client = this.supabaseService.getClient();
    const { data, error } = await client
      .from('subscriptions')
      .select('status, stripe_subscription_id')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    if (
      data?.stripe_subscription_id &&
      LIVE_STRIPE.includes(data.status as string)
    ) {
      throw new ConflictException(
        'This account already has a FORCOACH plan. Please contact support if you need help with it.',
      );
    }
    const apple = await getAppleSubscription(client, userId);
    if (apple && appleMayCharge(apple)) {
      throw new ConflictException(
        'This account already has a plan through Apple. You can manage it in your App Store subscriptions.',
      );
    }
    // Apple stores this on the purchase, tying it to the FORCOACH account.
    return { appAccountToken: userId };
  }

  /** Links a purchase (new or restored) to the signed-in coach. */
  async syncPurchase(userId: string, signedTransaction: string) {
    const tx = await this.appleStore.verifyTransaction(signedTransaction);
    const state = await this.appleStore.fetchState(
      tx.originalTransactionId,
      tx.environment,
    );
    if (!state) throw new BadRequestException('Subscription not found');

    const owner = await this.findOwner(state);
    if (owner && owner !== userId) throw new ConflictException(OTHER_ACCOUNT);

    await this.save(userId, state);
    return {
      hasAccess: appleGrantsAccess({
        status: state.status,
        expires_at: state.expiresAt.toISOString(),
      }),
    };
  }

  async handleNotification(signedPayload: string) {
    const ref = await this.appleStore.verifyNotification(signedPayload);
    if (ref) await this.refresh(ref.originalTransactionId, ref.environment);
  }

  private async refresh(id: string, environment: AppleEnvironment) {
    const state = await this.appleStore.fetchState(id, environment);
    if (!state) return;
    const owner = await this.findOwner(state);
    if (!owner) {
      // The coach deleted their FORCOACH account; nothing to update.
      this.logger.warn(`No account for Apple subscription ${id}`);
      return;
    }
    await this.save(owner, state);
  }

  /**
   * The account already linked to this subscription, or else the account that
   * started the purchase. Null when that account no longer exists, in which
   * case a new account may restore it.
   */
  private async findOwner(
    state: AppleSubscriptionState,
  ): Promise<string | null> {
    const client = this.supabaseService.getClient();
    const { data, error } = await client
      .from('apple_subscriptions')
      .select('user_id')
      .eq('original_transaction_id', state.originalTransactionId)
      .maybeSingle();
    if (error) throw error;
    if (data) return data.user_id as string;
    if (!state.appAccountToken) return null;

    const { data: found, error: userError } =
      await client.auth.admin.getUserById(state.appAccountToken);
    if (userError) {
      if (userError.status === 404) return null;
      throw userError;
    }
    return found.user?.id ?? null;
  }

  private async save(userId: string, state: AppleSubscriptionState) {
    const client = this.supabaseService.getClient();
    const values = {
      product_id: state.productId,
      plan: state.plan,
      status: state.status,
      environment: state.environment,
      expires_at: state.expiresAt.toISOString(),
      auto_renew: state.autoRenew,
    };
    // Insert if absent, then update only if it's ours: two accounts racing to
    // claim the same purchase can never take it from each other.
    const { error: insertError } = await client
      .from('apple_subscriptions')
      .upsert(
        {
          original_transaction_id: state.originalTransactionId,
          user_id: userId,
          ...values,
        },
        { onConflict: 'original_transaction_id', ignoreDuplicates: true },
      );
    if (insertError) throw insertError;

    const { data, error } = await client
      .from('apple_subscriptions')
      .update(values)
      .eq('original_transaction_id', state.originalTransactionId)
      .eq('user_id', userId)
      .select('user_id');
    if (error) throw error;
    if (!data?.length) throw new ConflictException(OTHER_ACCOUNT);

    this.logger.log(
      `Apple subscription ${state.originalTransactionId} (${state.environment}) -> ${state.status}`,
    );
  }

  /** Safety net for missed notifications: re-check anything past its end. */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async refreshExpired() {
    if (this.refreshing || !this.appleStore.isConfigured()) return;
    this.refreshing = true;
    try {
      const { data, error } = await this.supabaseService
        .getClient()
        .from('apple_subscriptions')
        .select('original_transaction_id, environment')
        .in('status', ['trialing', 'active', 'grace'])
        .lt('expires_at', new Date().toISOString())
        .order('expires_at', { ascending: false })
        .limit(200);
      if (error) throw error;
      for (const row of data ?? []) {
        try {
          await this.refresh(
            row.original_transaction_id as string,
            row.environment as AppleEnvironment,
          );
        } catch (err) {
          this.logger.error(
            `Couldn't refresh ${String(row.original_transaction_id)}: ${String(err)}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(`Apple refresh failed: ${String(err)}`);
    } finally {
      this.refreshing = false;
    }
  }
}
