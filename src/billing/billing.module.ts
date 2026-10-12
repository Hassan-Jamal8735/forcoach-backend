import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { StripeModule } from '../stripe/stripe.module';
import { SupportModule } from '../support/support.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';

@Module({
  imports: [AuthModule, SupabaseModule, StripeModule, SupportModule],
  controllers: [BillingController],
  providers: [BillingService],
})
export class BillingModule {}
