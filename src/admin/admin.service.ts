import {
  appleGrantsAccess,
  getAppleSubscription,
  type AppleSubscriptionRow,
} from '../apple/apple-access';
import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
const TREND_DAYS = 30;

@Injectable()
export class AdminService {
  constructor(private readonly supabaseService: SupabaseService) {}

  /**
   * Every coach account. Reads straight from Supabase Auth rather than a
   * mirrored profiles table, since auth.users is already the source of
   * truth for signup date / last login and we'd otherwise have to keep a
   * copy in sync for no benefit.
   */
  private async listAuthUsers() {
    const { data, error } = await this.supabaseService
      .getClient()
      .auth.admin.listUsers({ perPage: 1000 });
    if (error) throw error;
    return data.users;
  }

  private async countAll(table: 'studios' | 'events' | 'invoices') {
    const { count, error } = await this.supabaseService
      .getClient()
      .from(table)
      .select('id', { count: 'exact', head: true });
    if (error) throw error;
    return count ?? 0;
  }

  async getOverview() {
    const users = await this.listAuthUsers();
    const now = Date.now();
    const newThisWeek = users.filter(
      (u) => now - new Date(u.created_at).getTime() < WEEK_MS,
    ).length;
    const newThisMonth = users.filter(
      (u) => now - new Date(u.created_at).getTime() < MONTH_MS,
    ).length;

    const [totalStudios, totalClasses, totalInvoices] = await Promise.all([
      this.countAll('studios'),
      this.countAll('events'),
      this.countAll('invoices'),
    ]);

    const { count: unreadSupportCount, error: unreadError } =
      await this.supabaseService
        .getClient()
        .from('support_messages')
        .select('id', { count: 'exact', head: true })
        .eq('sender', 'user')
        .is('read_at', null);
    if (unreadError) throw unreadError;

    const { data: stripeSubscriptions, error: subsListError } =
      await this.supabaseService
        .getClient()
        .from('subscriptions')
        .select('user_id, status');
    if (subsListError) throw subsListError;

    // A live Apple plan replaces the coach's Stripe row in the stats. Sandbox
    // ones (TestFlight, App Review) aren't real customers.
    const { data: appleRows, error: appleError } = await this.supabaseService
      .getClient()
      .from('apple_subscriptions')
      .select('*')
      .eq('environment', 'Production');
    if (appleError) throw appleError;
    const byUser = new Map<string, { user_id: string; status: string }>();
    for (const s of stripeSubscriptions ?? []) {
      byUser.set(s.user_id as string, {
        user_id: s.user_id as string,
        status: s.status as string,
      });
    }
    for (const a of (appleRows ?? []) as AppleSubscriptionRow[]) {
      if (appleGrantsAccess(a)) {
        byUser.set(a.user_id, {
          user_id: a.user_id,
          status: a.status === 'trialing' ? 'trialing' : 'active',
        });
      }
    }
    const subscriptions = Array.from(byUser.values());
    const activeSubscriptions = subscriptions.filter(
      (s) => s.status === 'active' || s.status === 'trialing',
    ).length;

    const subscriptionBreakdown = this.buildSubscriptionBreakdown(
      subscriptions ?? [],
    );

    const thirtyDaysAgo = new Date(now - 30 * DAY_MS).toISOString();
    const { data: recentEvents, error: recentEventsError } =
      await this.supabaseService
        .getClient()
        .from('events')
        .select('user_id')
        .gte('created_at', thirtyDaysAgo);
    if (recentEventsError) throw recentEventsError;

    const activeUserIds = new Set((recentEvents ?? []).map((e) => e.user_id));
    const activeCoaches30d = activeUserIds.size;
    const inactiveCoaches = Math.max(0, users.length - activeCoaches30d);

    // Paying but not logging classes — the clearest churn signal we have:
    // money is being spent but the product isn't being used, so it's an
    // easy cancel whenever the coach gets around to it.
    const payingUserIds = new Set(
      (subscriptions ?? [])
        .filter((s) => s.status === 'active' || s.status === 'trialing')
        .map((s) => s.user_id),
    );
    const atRiskCount = Array.from(payingUserIds).filter(
      (id) => !activeUserIds.has(id),
    ).length;

    return {
      totalUsers: users.length,
      newUsersThisWeek: newThisWeek,
      newUsersThisMonth: newThisMonth,
      totalStudios,
      totalClasses,
      totalInvoices,
      unreadSupportCount: unreadSupportCount ?? 0,
      activeSubscriptions,
      signupTrend: this.buildSignupTrend(users),
      subscriptionBreakdown,
      activeCoaches30d,
      inactiveCoaches,
      atRiskCount,
    };
  }

  /** Daily new-signup counts for the last 30 days, oldest first. */
  private buildSignupTrend(users: { created_at: string }[]) {
    const counts = new Map<string, number>();
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const days: string[] = [];
    for (let i = TREND_DAYS - 1; i >= 0; i--) {
      const d = new Date(today.getTime() - i * DAY_MS);
      const key = d.toISOString().slice(0, 10);
      days.push(key);
      counts.set(key, 0);
    }

    const cutoff = today.getTime() - (TREND_DAYS - 1) * DAY_MS;
    for (const u of users) {
      const t = new Date(u.created_at).getTime();
      if (t < cutoff) continue;
      const key = new Date(t).toISOString().slice(0, 10);
      if (counts.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    return days.map((date) => ({ date, count: counts.get(date) ?? 0 }));
  }

  private buildSubscriptionBreakdown(
    subscriptions: { status: string }[],
  ): { status: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const s of subscriptions) {
      counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count);
  }

  /**
   * Per-user counts are one query per user per table rather than a single
   * grouped query — Supabase's JS client doesn't support GROUP BY counts
   * without a custom RPC. Fine at the current user count (a handful of
   * beta coaches); worth revisiting with an RPC if the user base grows
   * into the hundreds.
   */
  async listUsers() {
    const client = this.supabaseService.getClient();
    const users = await this.listAuthUsers();

    return Promise.all(
      users.map(async (u) => {
        const [
          { count: studioCount },
          { count: classCount },
          { count: invoiceCount },
          { count: unreadSupportCount },
          { data: subscription },
        ] = await Promise.all([
          client
            .from('studios')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', u.id),
          client
            .from('events')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', u.id),
          client
            .from('invoices')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', u.id),
          client
            .from('support_messages')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', u.id)
            .eq('sender', 'user')
            .is('read_at', null),
          client
            .from('subscriptions')
            .select(
              'status, promo_code, discount_percent_off, discount_duration, current_period_end, admin_override_until',
            )
            .eq('user_id', u.id)
            .maybeSingle(),
        ]);

        const apple = await getAppleSubscription(client, u.id);
        const appleLive = apple && appleGrantsAccess(apple) ? apple : null;

        return {
          id: u.id,
          email: u.email,
          fullName: (u.user_metadata?.full_name as string | undefined) ?? null,
          createdAt: u.created_at,
          lastSignInAt: u.last_sign_in_at ?? null,
          studioCount: studioCount ?? 0,
          classCount: classCount ?? 0,
          invoiceCount: invoiceCount ?? 0,
          unreadSupportCount: unreadSupportCount ?? 0,
          subscriptionStatus: appleLive
            ? appleLive.status === 'grace'
              ? 'past_due'
              : appleLive.status
            : (subscription?.status ?? 'none'),
          promoCode: subscription?.promo_code ?? null,
          discountPercentOff: subscription?.discount_percent_off ?? null,
          discountDuration: subscription?.discount_duration ?? null,
          adminOverrideUntil: subscription?.admin_override_until ?? null,
          accessReason: appleLive
            ? `Apple, ${appleLive.plan}${appleLive.environment === 'Sandbox' ? ' (test purchase)' : ''}`
            : this.describeAccess(subscription),
        };
      }),
    );
  }

  /**
   * A human-readable reason for a coach's current access state, so Aya
   * doesn't have to cross-reference Stripe to answer "why can't I log in".
   */
  private describeAccess(
    subscription: {
      status: string;
      current_period_end: string | null;
      admin_override_until: string | null;
    } | null,
  ): string {
    const now = Date.now();
    if (
      subscription?.admin_override_until &&
      new Date(subscription.admin_override_until).getTime() > now
    ) {
      const until = new Date(
        subscription.admin_override_until,
      ).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      return `Admin override until ${until}`;
    }
    switch (subscription?.status) {
      case 'trialing': {
        if (!subscription.current_period_end) return 'Trial active';
        const end = new Date(
          subscription.current_period_end,
        ).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        return `Trial ends ${end}`;
      }
      case 'active':
        return 'Active';
      case 'past_due':
        return 'Payment failed';
      case 'unpaid':
        return 'Payment failed';
      case 'canceled':
        return 'Canceled';
      case 'incomplete':
        return 'Checkout started, not finished';
      default:
        return 'Never subscribed';
    }
  }

  /** Grants access for N days regardless of Stripe status — see migration 009. */
  async grantAccess(userId: string, days: number) {
    const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const { error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .upsert(
        { user_id: userId, admin_override_until: until.toISOString() },
        { onConflict: 'user_id' },
      );
    if (error) throw error;
    return { adminOverrideUntil: until.toISOString() };
  }

  async revokeAccess(userId: string) {
    const { error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .update({ admin_override_until: null })
      .eq('user_id', userId);
    if (error) throw error;
    return { success: true };
  }

  async listSupportThreads() {
    const client = this.supabaseService.getClient();
    const [{ data: messages, error }, users] = await Promise.all([
      client
        .from('support_messages')
        .select('*')
        .order('created_at', { ascending: false }),
      this.listAuthUsers(),
    ]);
    if (error) throw error;

    const userById = new Map(users.map((u) => [u.id, u]));
    const threads = new Map<
      string,
      {
        userId: string;
        email: string;
        fullName: string | null;
        lastMessage: string;
        lastMessageAt: string;
        unreadCount: number;
      }
    >();

    for (const m of messages) {
      const existing = threads.get(m.user_id);
      if (!existing) {
        const user = userById.get(m.user_id);
        threads.set(m.user_id, {
          userId: m.user_id,
          email: user?.email ?? 'unknown',
          fullName:
            (user?.user_metadata?.full_name as string | undefined) ?? null,
          lastMessage: m.body,
          lastMessageAt: m.created_at,
          unreadCount: m.sender === 'user' && !m.read_at ? 1 : 0,
        });
      } else if (m.sender === 'user' && !m.read_at) {
        existing.unreadCount += 1;
      }
    }

    return Array.from(threads.values()).sort((a, b) =>
      a.lastMessageAt < b.lastMessageAt ? 1 : -1,
    );
  }

  async getThreadMessages(userId: string) {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('support_messages')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data;
  }

  async sendAdminMessage(userId: string, body: string) {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('support_messages')
      .insert({ user_id: userId, sender: 'admin', body })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async markThreadReadByAdmin(userId: string) {
    const { error } = await this.supabaseService
      .getClient()
      .from('support_messages')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('sender', 'user')
      .is('read_at', null);
    if (error) throw error;
    return { success: true };
  }
}
