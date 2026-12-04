import { isAllowedAppReturnUrl } from '../common/app-return';
import {
  appleGrantsAccess,
  appleMayCharge,
  getAppleSubscription,
} from '../apple/apple-access';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { SupabaseService } from '../supabase/supabase.service';
import { StripeService } from '../stripe/stripe.service';
import { MailService } from '../support/mail.service';

type SubscriptionStatus =
  'incomplete' | 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid';
export type Plan = 'monthly' | 'yearly';
const TRIAL_DAYS = 15;
// At most one "how to get a plan" email per coach per week.
const PLAN_INFO_EMAIL_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly stripe: Stripe;
  private readonly priceIds: Record<Plan, string>;
  private readonly webOrigin: string;

  constructor(
    private readonly config: ConfigService,
    private readonly supabaseService: SupabaseService,
    private readonly stripeService: StripeService,
    private readonly mailService: MailService,
  ) {
    this.stripe = this.stripeService.client;
    this.priceIds = {
      monthly: this.config.getOrThrow<string>('STRIPE_PRICE_ID_MONTHLY'),
      yearly: this.config.getOrThrow<string>('STRIPE_PRICE_ID_YEARLY'),
    };
    this.webOrigin = this.config.get<string>(
      'WEB_ORIGIN',
      'http://localhost:3000',
    );
  }

  /** Whether an inactive subscription should actually block access yet. */
  private isEnforced(): boolean {
    return this.config.get<string>('ENFORCE_SUBSCRIPTION', 'false') === 'true';
  }

  private async getRow(userId: string) {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  /**
   * Every coach gets exactly one Stripe customer, created the first time
   * they start checkout. Reused on every later checkout/portal call rather
   * than creating a new one each time.
   */
  private async getOrCreateCustomer(
    userId: string,
    email: string,
  ): Promise<string> {
    const existing = await this.getRow(userId);
    if (existing?.stripe_customer_id) return existing.stripe_customer_id;

    const customer = await this.stripe.customers.create({
      email,
      metadata: { forcoach_user_id: userId },
    });

    // A row can already exist with no Stripe customer yet — e.g. admin
    // granted access before this coach ever started checkout. Update it in
    // place instead of inserting a second row for the same user.
    const { error } = existing
      ? await this.supabaseService
          .getClient()
          .from('subscriptions')
          .update({ stripe_customer_id: customer.id })
          .eq('user_id', userId)
      : await this.supabaseService.getClient().from('subscriptions').insert({
          user_id: userId,
          stripe_customer_id: customer.id,
          status: 'incomplete',
        });
    if (error) throw error;

    return customer.id;
  }

  // Stripe only accepts http(s) return URLs, so mobile flows go through a small
  // web page that immediately hands off to the app's deep link.
  private returnUrl(
    fallbackPath: string,
    returnTo: string | undefined,
    status: string,
  ) {
    if (!isAllowedAppReturnUrl(returnTo))
      return `${this.webOrigin}${fallbackPath}`;
    return `${this.webOrigin}/mobile-return?${new URLSearchParams({ status, to: returnTo }).toString()}`;
  }

  async createCheckoutSession(
    userId: string,
    email: string,
    plan: Plan,
    returnTo?: string,
  ) {
    const apple = await getAppleSubscription(
      this.supabaseService.getClient(),
      userId,
    );
    if (apple && appleMayCharge(apple)) {
      throw new BadRequestException(
        'Your plan is billed by Apple. Manage it in your App Store subscriptions.',
      );
    }

    const customerId = await this.getOrCreateCustomer(userId, email);

    // Stripe won't allow allow_promotion_codes and a pre-applied discount on
    // the same session, so the yearly plan's standing discount (set in the
    // admin panel) takes over the discount slot instead of manual entry —
    // monthly keeps promo-code entry for beta-tester-style one-off codes.
    const yearlyCouponId =
      plan === 'yearly' ? await this.getYearlyDiscountCouponId() : null;

    const session = await this.stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: this.priceIds[plan], quantity: 1 }],
      ...(yearlyCouponId
        ? { discounts: [{ coupon: yearlyCouponId }] }
        : { allow_promotion_codes: true }),
      success_url: this.returnUrl(
        '/settings?billing=success',
        returnTo,
        'success',
      ),
      cancel_url: this.returnUrl(
        '/settings?billing=cancelled',
        returnTo,
        'cancelled',
      ),
      subscription_data: {
        trial_period_days: TRIAL_DAYS,
        metadata: { forcoach_user_id: userId },
      },
    });

    if (!session.url) {
      throw new BadRequestException('Stripe did not return a checkout URL');
    }
    return { url: session.url };
  }

  private async getYearlyDiscountCouponId(): Promise<string | null> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('billing_settings')
      .select('yearly_discount_coupon_id')
      .eq('id', 1)
      .maybeSingle();
    if (error) throw error;
    return data?.yearly_discount_coupon_id ?? null;
  }

  async createPortalSession(userId: string, returnTo?: string) {
    const row = await this.getRow(userId);
    if (!row?.stripe_customer_id) {
      // Can happen for a coach who only has admin-granted access and has
      // never actually subscribed through Stripe — nothing to manage yet.
      throw new BadRequestException('No billing account yet — subscribe first');
    }

    const session = await this.stripe.billingPortal.sessions.create({
      customer: row.stripe_customer_id,
      return_url: this.returnUrl('/settings', returnTo, 'portal'),
    });
    return { url: session.url };
  }

  async getStatus(userId: string) {
    const row = await this.getRow(userId);
    const status = (row?.status as SubscriptionStatus | undefined) ?? 'none';
    const enforced = this.isEnforced();
    const overrideActive =
      !!row?.admin_override_until &&
      new Date(row.admin_override_until).getTime() > Date.now();
    const stripeActive = status === 'active' || status === 'trialing';
    const apple = await getAppleSubscription(
      this.supabaseService.getClient(),
      userId,
    );
    const hasAccess =
      !enforced ||
      overrideActive ||
      stripeActive ||
      (!!apple && appleGrantsAccess(apple));

    // Which store the coach's plan is with: a live Stripe plan first, then an
    // Apple plan that Apple is (or may still be) charging for.
    const applePlan =
      apple && !stripeActive && appleMayCharge(apple) ? apple : null;
    const source: 'stripe' | 'apple' | 'granted' | null = applePlan
      ? 'apple'
      : stripeActive || status === 'past_due'
        ? 'stripe'
        : overrideActive
          ? 'granted'
          : null;

    const { data: settings } = await this.supabaseService
      .getClient()
      .from('billing_settings')
      .select('yearly_discount_percent_off')
      .eq('id', 1)
      .maybeSingle();

    return {
      source,
      // Grace = Apple is retrying a failed payment while access continues.
      status:
        applePlan?.status === 'grace'
          ? 'past_due'
          : (applePlan?.status ?? status),
      currentPeriodEnd: applePlan
        ? applePlan.expires_at
        : (row?.current_period_end ?? null),
      cancelAtPeriodEnd: applePlan
        ? !applePlan.auto_renew
        : (row?.cancel_at_period_end ?? false),
      promoCode: row?.promo_code ?? null,
      discountPercentOff: row?.discount_percent_off ?? null,
      plan: applePlan?.plan ?? (row?.plan as Plan | undefined) ?? null,
      yearlyDiscountPercentOff: settings?.yearly_discount_percent_off ?? null,
      adminOverrideUntil: row?.admin_override_until ?? null,
      enforced,
      hasAccess,
    };
  }

  async sendPlanInfoEmail(userId: string, email: string) {
    const { hasAccess } = await this.getStatus(userId);
    if (hasAccess || !email) return { sent: false };

    const admin = this.supabaseService.getClient().auth.admin;
    const { data, error } = await admin.getUserById(userId);
    if (error) throw error;
    const appMetadata = data.user.app_metadata ?? {};
    const lastSent = Date.parse(
      String(appMetadata.plan_info_email_sent_at ?? ''),
    );
    if (!Number.isNaN(lastSent) && Date.now() - lastSent < PLAN_INFO_EMAIL_INTERVAL_MS) {
      return { sent: false };
    }

    const name = String(data.user.user_metadata?.full_name ?? '').trim();
    await this.mailService.send(
      email,
      'Choose your FORCOACH plan',
      [
        `Hi${name ? ` ${name.split(' ')[0]}` : ''},`,
        '',
        'Thanks for joining FORCOACH. To start using the app, choose your plan on our website:',
        '',
        `${this.webOrigin}/subscribe`,
        '',
        `Log in with ${email}, pick monthly or yearly, and your ${TRIAL_DAYS}-day free trial starts straight away.`,
        'Then open the app again and tap Refresh.',
        '',
        'Questions? Just reply to this email.',
        '',
        'The FORCOACH team',
      ].join('\n'),
    );

    await admin.updateUserById(userId, {
      app_metadata: {
        ...appMetadata,
        plan_info_email_sent_at: new Date().toISOString(),
      },
    });
    return { sent: true };
  }

  verifyWebhookSignature(payload: Buffer, signature: string): Stripe.Event {
    const secret = this.config.getOrThrow<string>('STRIPE_WEBHOOK_SECRET');
    return this.stripe.webhooks.constructEvent(payload, signature, secret);
  }

  /**
   * Keeps our subscriptions row in sync with Stripe. Always matched by
   * stripe_customer_id — every row is created with one at checkout time, so
   * every subscription event has somewhere to land.
   */
  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription =
          event.type === 'checkout.session.completed'
            ? await this.resolveSubscriptionFromSession(event.data.object)
            : event.data.object;
        if (subscription) await this.upsertFromSubscription(subscription);
        break;
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        await this.upsertFromSubscription(subscription);
        break;
      }
      default:
        // Not every Stripe event matters to us — anything else is ignored.
        break;
    }
  }

  private async resolveSubscriptionFromSession(
    session: Stripe.Checkout.Session,
  ): Promise<Stripe.Subscription | null> {
    if (!session.subscription) return null;
    const id =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription.id;
    return this.stripe.subscriptions.retrieve(id);
  }

  private async upsertFromSubscription(subscription: Stripe.Subscription) {
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer.id;

    const item = subscription.items.data[0];
    const periodEndTs = item?.current_period_end;
    const discount = await this.resolveDiscount(subscription.id);
    // Derived from the interval rather than matching against our configured
    // price IDs, so an old/renamed price still resolves correctly.
    const interval = item?.price.recurring?.interval;
    const plan: Plan | null =
      interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : null;

    const { error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .update({
        stripe_subscription_id: subscription.id,
        status: subscription.status,
        current_period_end: periodEndTs
          ? new Date(periodEndTs * 1000).toISOString()
          : null,
        cancel_at_period_end: subscription.cancel_at_period_end,
        promo_code: discount?.code ?? null,
        discount_percent_off: discount?.percentOff ?? null,
        discount_duration: discount?.duration ?? null,
        plan,
      })
      .eq('stripe_customer_id', customerId);

    if (error) throw error;
    this.logger.log(
      `Subscription ${subscription.id} for customer ${customerId} -> ${subscription.status}`,
    );
  }

  /**
   * Re-fetches with discounts expanded — webhook payloads don't reliably
   * carry expanded coupon/promotion-code text, so this normalizes it
   * regardless of which event triggered the update.
   */
  private async resolveDiscount(subscriptionId: string): Promise<{
    code: string | null;
    percentOff: number | null;
    duration: string | null;
  } | null> {
    const fresh = await this.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['discounts.source.coupon', 'discounts.promotion_code'],
    });
    const discount = fresh.discounts?.[0];
    if (!discount || typeof discount === 'string') return null;

    const rawCoupon = discount.source.coupon;
    const coupon = typeof rawCoupon === 'string' ? null : rawCoupon;
    const promotionCode =
      typeof discount.promotion_code === 'string'
        ? null
        : discount.promotion_code;

    return {
      code: promotionCode?.code ?? null,
      percentOff: coupon?.percent_off ?? null,
      duration: coupon?.duration ?? null,
    };
  }
}
