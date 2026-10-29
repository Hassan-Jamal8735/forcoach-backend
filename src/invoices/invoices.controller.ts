import { SubscriptionGuard } from '../access/subscription.guard';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { renderToBuffer } from '@react-pdf/renderer';
import { ZipArchive } from 'archiver';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard';
import type { AuthenticatedRequest } from '../auth/supabase-auth.guard';
import { InvoicesService } from './invoices.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { UpdateLineItemDto } from './dto/update-line-item.dto';
import { InvoicePdf } from './pdf/invoice-pdf';

@Controller('invoices')
@UseGuards(SupabaseAuthGuard, SubscriptionGuard)
export class InvoicesController {
  constructor(private readonly invoicesService: InvoicesService) {}

  @Get()
  list(@Req() request: AuthenticatedRequest) {
    return this.invoicesService.list(request.user.id);
  }

  // Registered before ':id' so "export" isn't swallowed as an invoice id.
  @Get('export')
  async exportZip(
    @Req() request: AuthenticatedRequest,
    @Query('year') year: string,
    @Query('tz') tz: string | undefined,
    @Res() res: Response,
  ) {
    const targetYear = Number(year) || new Date().getFullYear();
    const all = await this.invoicesService.list(request.user.id);
    const invoices = all.filter(
      (inv) =>
        inv.status !== 'draft' &&
        new Date(inv.issue_date ?? inv.created_at).getFullYear() === targetYear,
    );

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoices-${targetYear}.zip"`,
    );

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.pipe(res);

    const coach = this.buildCoachInfo(request);
    const currency = this.buildCurrency(request);
    const timeZone = this.resolveTimeZone(request, tz);

    for (const inv of invoices) {
      const { lineItems } = await this.invoicesService.findOne(
        request.user.id,
        inv.id,
      );
      const buffer = await renderToBuffer(
        InvoicePdf({ invoice: inv, lineItems, coach, currency, timeZone }),
      );
      const filename = `${inv.invoice_number ?? inv.id}.pdf`;
      archive.append(buffer, { name: filename });
    }

    await archive.finalize();
  }

  @Get(':id')
  findOne(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    return this.invoicesService.findOne(request.user.id, id);
  }

  @Post()
  create(@Req() request: AuthenticatedRequest, @Body() dto: CreateInvoiceDto) {
    return this.invoicesService.create(request.user.id, dto);
  }

  @Patch(':id')
  update(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceDto,
  ) {
    return this.invoicesService.update(request.user.id, id, dto);
  }

  @Patch(':id/line-items/:lineItemId')
  updateLineItem(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('lineItemId') lineItemId: string,
    @Body() dto: UpdateLineItemDto,
  ) {
    return this.invoicesService.updateLineItemRate(
      request.user.id,
      id,
      lineItemId,
      dto.rate,
    );
  }

  @Post(':id/generate')
  generate(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    return this.invoicesService.generate(request.user.id, id);
  }

  @Post(':id/archive')
  archive(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    return this.invoicesService.archive(request.user.id, id);
  }

  @Delete(':id')
  remove(@Req() request: AuthenticatedRequest, @Param('id') id: string) {
    return this.invoicesService.remove(request.user.id, id);
  }

  @Get(':id/pdf')
  async downloadPdf(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('tz') tz: string | undefined,
    @Res() res: Response,
  ) {
    const { invoice, lineItems } = await this.invoicesService.findOne(
      request.user.id,
      id,
    );

    const buffer = await renderToBuffer(
      InvoicePdf({
        invoice,
        lineItems,
        coach: this.buildCoachInfo(request),
        currency: this.buildCurrency(request),
        timeZone: this.resolveTimeZone(request, tz),
      }),
    );

    const filename = `${invoice.invoice_number ?? 'invoice-draft'}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  private buildCoachInfo(request: AuthenticatedRequest) {
    const metadata = request.user.user_metadata as Record<string, unknown>;
    return {
      fullName: (metadata?.full_name as string | undefined) ?? '',
      email: request.user.email ?? '',
      siret: (metadata?.siret as string | undefined) ?? null,
      iban: (metadata?.iban as string | undefined) ?? null,
      bankAccountName:
        (metadata?.bank_account_name as string | undefined) ?? null,
      bankName: (metadata?.bank_name as string | undefined) ?? null,
      bankAddress: (metadata?.bank_address as string | undefined) ?? null,
      bankPhone: (metadata?.bank_phone as string | undefined) ?? null,
    };
  }

  // The server runs in UTC, so class dates/times on the PDF have to be
  // formatted in the coach's own zone: the device/browser zone the client
  // sends, else the one saved on their profile, else Paris.
  private resolveTimeZone(request: AuthenticatedRequest, tz?: string) {
    const metadata = request.user.user_metadata as Record<string, unknown>;
    const candidates = [tz, metadata?.timezone as string | undefined];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        new Intl.DateTimeFormat('en-GB', { timeZone: candidate });
        return candidate;
      } catch {
        // not a valid IANA zone; try the next one
      }
    }
    return 'Europe/Paris';
  }

  private buildCurrency(request: AuthenticatedRequest) {
    const metadata = request.user.user_metadata as Record<string, unknown>;
    const supported = ['EUR', 'USD', 'GBP', 'AED', 'KWD'] as const;
    return supported.find((c) => c === metadata?.currency) ?? 'EUR';
  }
}
