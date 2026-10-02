import {
  Controller,
  Delete,
  ForbiddenException,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard';
import type { AuthenticatedRequest } from '../auth/supabase-auth.guard';
import { AccountService } from './account.service';

@Controller('account')
@UseGuards(SupabaseAuthGuard)
export class AccountController {
  constructor(
    private readonly accountService: AccountService,
    private readonly config: ConfigService,
  ) {}

  // Required by the App Store and Play Store: accounts created in the app
  // must be deletable from the app.
  @Delete()
  remove(@Req() request: AuthenticatedRequest) {
    const adminEmail = this.config.get<string>(
      'ADMIN_EMAIL',
      'contact@forcoach.io',
    );
    if (request.user.email === adminEmail) {
      throw new ForbiddenException(
        'The admin account cannot be deleted from the app.',
      );
    }
    return this.accountService.deleteAccount(request.user.id);
  }
}
