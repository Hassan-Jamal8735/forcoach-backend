import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { appleGrantsAccess, getAppleSubscription } from '../apple/apple-access';
import { SupabaseService } from '../supabase/supabase.service';

/**
 * Same access rule as BillingService.getStatus().hasAccess, kept separate
 * (DB only, no Stripe) so any module can use it without pulling in billing.
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly config: ConfigService,
  ) {}

  async hasAccess(userId: string, email: string | undefined): Promise<boolean> {
    if (this.config.get<string>('ENFORCE_SUBSCRIPTION', 'false') !== 'true') {
      return true;
    }
    if (
      email &&
      email === this.config.get<string>('ADMIN_EMAIL', 'contact@forcoach.io')
    ) {
      return true;
    }
    const client = this.supabaseService.getClient();
    const { data, error } = await client
      .from('subscriptions')
      .select('status, admin_override_until')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    const overrideActive =
      !!data?.admin_override_until &&
      new Date(data.admin_override_until).getTime() > Date.now();
    if (
      overrideActive ||
      data?.status === 'active' ||
      data?.status === 'trialing'
    ) {
      return true;
    }
    const apple = await getAppleSubscription(client, userId);
    return !!apple && appleGrantsAccess(apple);
  }
}
