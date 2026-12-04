import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard';
import type { AuthenticatedRequest } from '../auth/supabase-auth.guard';
import { AppleBillingService } from './apple-billing.service';
import { AppleSyncDto } from './apple.dto';

@Controller('billing/apple')
export class AppleController {
  constructor(private readonly appleBilling: AppleBillingService) {}

  @Post('prepare')
  @UseGuards(SupabaseAuthGuard)
  prepare(@Req() request: AuthenticatedRequest) {
    return this.appleBilling.preparePurchase(request.user.id);
  }

  @Post('sync')
  @UseGuards(SupabaseAuthGuard)
  sync(@Req() request: AuthenticatedRequest, @Body() dto: AppleSyncDto) {
    return this.appleBilling.syncPurchase(
      request.user.id,
      dto.signedTransaction,
    );
  }

  // App Store Server Notifications V2. No user session: authenticated by
  // Apple's signature. Not a DTO, so a field Apple adds later can't cause a
  // 400 from the global validation pipe.
  @Post('notifications')
  @HttpCode(200)
  async notifications(@Body() body: Record<string, unknown>) {
    const payload = body?.signedPayload;
    if (typeof payload !== 'string' || payload.length > 100_000) {
      throw new BadRequestException('Missing signedPayload');
    }
    await this.appleBilling.handleNotification(payload);
    return { received: true };
  }
}
