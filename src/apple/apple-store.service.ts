import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AppStoreServerAPIClient,
  Environment,
  OfferDiscountType,
  SignedDataVerifier,
  Status,
  VerificationException,
  VerificationStatus,
} from '@apple/app-store-server-library';
import { APPLE_ROOT_CA_G3 } from './apple-root-ca';

export type ApplePlan = 'monthly' | 'yearly';
export type AppleStatus =
  'trialing' | 'active' | 'grace' | 'past_due' | 'canceled';
export type AppleEnvironment = 'Production' | 'Sandbox';

export type AppleSubscriptionState = {
  originalTransactionId: string;
  appAccountToken: string | null;
  productId: string;
  plan: ApplePlan;
  status: AppleStatus;
  environment: AppleEnvironment;
  expiresAt: Date;
  autoRenew: boolean;
};

type Clients = { api: AppStoreServerAPIClient; verifier: SignedDataVerifier };

/** Talks to Apple: verifies signed data and reads current subscription state. */
@Injectable()
export class AppleStoreService {
  private readonly cache = new Map<AppleEnvironment, Clients>();

  constructor(private readonly config: ConfigService) {}

  isConfigured(): boolean {
    return [
      'APPLE_IAP_KEY_BASE64',
      'APPLE_IAP_KEY_ID',
      'APPLE_IAP_ISSUER_ID',
      'APPLE_APP_ID',
    ].every((key) => !!this.config.get<string>(key));
  }

  planFor(productId: string | undefined): ApplePlan | null {
    if (productId === 'io.forcoach.app.monthly') return 'monthly';
    if (productId === 'io.forcoach.app.yearly') return 'yearly';
    return null;
  }

  private clients(environment: AppleEnvironment): Clients {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'App Store purchases are not available yet.',
      );
    }
    const cached = this.cache.get(environment);
    if (cached) return cached;

    const env =
      environment === 'Production'
        ? Environment.PRODUCTION
        : Environment.SANDBOX;
    const bundleId = 'io.forcoach.app';
    const created: Clients = {
      api: new AppStoreServerAPIClient(
        Buffer.from(
          this.config.getOrThrow<string>('APPLE_IAP_KEY_BASE64'),
          'base64',
        ).toString('utf8'),
        this.config.getOrThrow<string>('APPLE_IAP_KEY_ID'),
        this.config.getOrThrow<string>('APPLE_IAP_ISSUER_ID'),
        bundleId,
        env,
      ),
      verifier: new SignedDataVerifier(
        [APPLE_ROOT_CA_G3],
        true,
        env,
        bundleId,
        Number(this.config.getOrThrow<string>('APPLE_APP_ID')),
      ),
    };
    this.cache.set(environment, created);
    return created;
  }

  /**
   * TestFlight and App Review purchase in Apple's sandbox even against the
   * production API, so both are tried. Each verifier only accepts data from
   * its own environment.
   */
  private async inEitherEnvironment<T>(
    verify: (verifier: SignedDataVerifier) => Promise<T>,
  ): Promise<{ value: T; environment: AppleEnvironment }> {
    const environments: AppleEnvironment[] = ['Production', 'Sandbox'];
    for (const environment of environments) {
      const { verifier } = this.clients(environment);
      try {
        return { value: await verify(verifier), environment };
      } catch (err) {
        if (!(err instanceof VerificationException)) throw err;
        // Apple's revocation service couldn't be reached: temporary, so let
        // the app (or Apple's notification retry) try again.
        if (err.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
          throw new ServiceUnavailableException(
            'Apple could not be reached. Please try again.',
          );
        }
      }
    }
    throw new BadRequestException('Invalid App Store data');
  }

  async verifyTransaction(signedTransaction: string) {
    const { value, environment } = await this.inEitherEnvironment((v) =>
      v.verifyAndDecodeTransaction(signedTransaction),
    );
    if (!value.originalTransactionId || !this.planFor(value.productId)) {
      throw new BadRequestException('Unknown App Store product');
    }
    return {
      originalTransactionId: value.originalTransactionId,
      environment,
    };
  }

  /** Null for notifications that aren't about a subscription (e.g. TEST). */
  async verifyNotification(signedPayload: string) {
    const { value, environment } = await this.inEitherEnvironment((v) =>
      v.verifyAndDecodeNotification(signedPayload),
    );
    const signed = value.data?.signedTransactionInfo;
    if (!signed) return null;
    const { verifier } = this.clients(environment);
    const tx = await verifier.verifyAndDecodeTransaction(signed);
    if (!tx.originalTransactionId || !this.planFor(tx.productId)) return null;
    return { originalTransactionId: tx.originalTransactionId, environment };
  }

  /**
   * The subscription as Apple sees it right now. Used instead of trusting the
   * transaction we were handed, which may be old, replayed or since refunded.
   */
  async fetchState(
    originalTransactionId: string,
    environment: AppleEnvironment,
  ): Promise<AppleSubscriptionState | null> {
    const { api, verifier } = this.clients(environment);
    const response = await api.getAllSubscriptionStatuses(
      originalTransactionId,
    );
    const item = (response.data ?? [])
      .flatMap((group) => group.lastTransactions ?? [])
      .find((t) => t.originalTransactionId === originalTransactionId);
    if (!item?.signedTransactionInfo) return null;

    const tx = await verifier.verifyAndDecodeTransaction(
      item.signedTransactionInfo,
    );
    const renewal = item.signedRenewalInfo
      ? await verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo)
      : null;
    const plan = this.planFor(tx.productId);
    if (!plan || !tx.productId || !tx.expiresDate) return null;

    const inGrace = item.status === Status.BILLING_GRACE_PERIOD;
    return {
      originalTransactionId,
      appAccountToken: tx.appAccountToken?.toLowerCase() ?? null,
      productId: tx.productId,
      plan,
      status: this.mapStatus(
        item.status,
        tx.offerDiscountType === OfferDiscountType.FREE_TRIAL,
      ),
      environment,
      expiresAt: new Date(
        (inGrace && renewal?.gracePeriodExpiresDate) || tx.expiresDate,
      ),
      autoRenew: renewal?.autoRenewStatus === 1,
    };
  }

  private mapStatus(status: number | undefined, isTrial: boolean): AppleStatus {
    switch (status) {
      case Status.ACTIVE:
        return isTrial ? 'trialing' : 'active';
      case Status.BILLING_GRACE_PERIOD:
        return 'grace';
      case Status.BILLING_RETRY:
        return 'past_due';
      default:
        return 'canceled';
    }
  }
}
