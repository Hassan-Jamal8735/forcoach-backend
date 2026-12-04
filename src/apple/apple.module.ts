import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { AppleBillingService } from './apple-billing.service';
import { AppleController } from './apple.controller';
import { AppleStoreService } from './apple-store.service';

@Module({
  imports: [AuthModule, SupabaseModule],
  controllers: [AppleController],
  providers: [AppleStoreService, AppleBillingService],
})
export class AppleModule {}
