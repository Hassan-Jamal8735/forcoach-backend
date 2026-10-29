import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer';
import type { Tables } from '../../supabase/types/database.types';

type Invoice = Tables<'invoices'>;
type LineItem = Tables<'invoice_line_items'>;

export type InvoicePdfCoach = {
  fullName: string;
  email: string;
  siret: string | null;
  iban: string | null;
  bankAccountName: string | null;
  bankName: string | null;
  bankAddress: string | null;
  bankPhone: string | null;
};

export type CurrencyCode = 'EUR' | 'USD' | 'GBP' | 'AED' | 'KWD';

const CHARCOAL = '#1c1c1c';
const MUTED = '#6e5f5c';
const BORDER = '#e4e0dd';
const BG_SOFT = '#f7f6f4';

const styles = StyleSheet.create({
  page: {
    padding: 48,
    fontSize: 10,
    color: CHARCOAL,
    fontFamily: 'Helvetica',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 32,
  },
  brand: {
    fontSize: 20,
    fontFamily: 'Helvetica-Bold',
    letterSpacing: 1,
  },
  brandTagline: {
    fontSize: 8,
    color: MUTED,
    marginTop: 2,
  },
  invoiceTitle: {
    fontSize: 16,
    fontFamily: 'Helvetica-Bold',
    textAlign: 'right',
  },
  invoiceMetaText: {
    fontSize: 9,
    color: MUTED,
    textAlign: 'right',
    marginTop: 2,
  },
  partiesRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 28,
  },
  partyBlock: {
    width: '45%',
  },
  partyLabel: {
    fontSize: 8,
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  partyName: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    marginBottom: 2,
  },
  partyLine: {
    fontSize: 9,
    color: MUTED,
    marginBottom: 1,
  },
  metaGrid: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: BORDER,
    paddingVertical: 10,
    marginBottom: 24,
  },
  metaCell: {
    flex: 1,
  },
  metaCellLabel: {
    fontSize: 8,
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 3,
  },
  metaCellValue: {
    fontSize: 10,
    fontFamily: 'Helvetica-Bold',
  },
  table: {
    marginBottom: 20,
  },
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: BG_SOFT,
    paddingVertical: 8,
    paddingHorizontal: 8,
  },
  tableRow: {
    flexDirection: 'row',
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderColor: BORDER,
  },
  colDate: { width: '15%' },
  colTime: { width: '15%' },
  colTitle: { width: '30%' },
  colHours: { width: '12%', textAlign: 'right' },
  colRate: { width: '14%', textAlign: 'right' },
  colAmount: { width: '14%', textAlign: 'right' },
  tableHeaderText: {
    fontSize: 8,
    color: MUTED,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  tableCellText: {
    fontSize: 9,
  },
  summary: {
    alignSelf: 'flex-end',
    width: '45%',
    marginBottom: 32,
  },
  summaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  summaryLabel: {
    fontSize: 9,
    color: MUTED,
  },
  summaryValue: {
    fontSize: 9,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 8,
    marginTop: 4,
    borderTopWidth: 1,
    borderColor: CHARCOAL,
  },
  totalLabel: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
  },
  totalValue: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
  },
  paymentDetails: {
    marginBottom: 16,
    paddingTop: 12,
    borderTopWidth: 1,
    borderColor: BORDER,
  },
  notes: {
    fontSize: 9,
    color: MUTED,
    marginBottom: 24,
  },
  footer: {
    position: 'absolute',
    bottom: 36,
    left: 48,
    right: 48,
    fontSize: 8,
    color: MUTED,
    textAlign: 'center',
    borderTopWidth: 1,
    borderColor: BORDER,
    paddingTop: 10,
  },
});

// Matches the web app's formatter so an invoice reads the same on screen
// and in the PDF.
function makeCurrencyFormatter(currency: CurrencyCode) {
  return (value: number): string =>
    new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(
      value,
    );
}

// Class dates take the coach's zone; invoice-level dates (period, due,
// issue) are left in the server's zone as before, since the web stores those
// as UTC midnights.
function formatDate(value: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(value));
}

// Class time as "14:00-15:00" in the coach's timezone. The end isn't stored
// on the line item, but start + snapshotted duration gives it exactly.
function formatTimeRange(start: string, hours: number, timeZone: string): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  });
  const startDate = new Date(start);
  const endDate = new Date(startDate.getTime() + Math.round(hours * 60) * 60_000);
  return `${time.format(startDate)}-${time.format(endDate)}`;
}

export function InvoicePdf({
  invoice,
  lineItems,
  coach,
  currency = 'EUR',
  timeZone = 'Europe/Paris',
}: {
  invoice: Invoice;
  lineItems: LineItem[];
  coach: InvoicePdfCoach;
  currency?: CurrencyCode;
  timeZone?: string;
}) {
  const formatCurrency = makeCurrencyFormatter(currency);

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <View>
            <Text style={styles.brand}>FORCOACH</Text>
            <Text style={styles.brandTagline}>Coaching invoice</Text>
          </View>
          <View>
            <Text style={styles.invoiceTitle}>
              {invoice.invoice_number ?? 'DRAFT'}
            </Text>
            {invoice.issue_date && (
              <Text style={styles.invoiceMetaText}>
                Issued {formatDate(invoice.issue_date)}
              </Text>
            )}
          </View>
        </View>

        <View style={styles.partiesRow}>
          <View style={styles.partyBlock}>
            <Text style={styles.partyLabel}>From</Text>
            <Text style={styles.partyName}>{coach.fullName || coach.email}</Text>
            {coach.siret && (
              <Text style={styles.partyLine}>SIRET: {coach.siret}</Text>
            )}
            <Text style={styles.partyLine}>{coach.email}</Text>
          </View>
          <View style={styles.partyBlock}>
            <Text style={styles.partyLabel}>Billed to</Text>
            <Text style={styles.partyName}>{invoice.studio_name}</Text>
          </View>
        </View>

        <View style={styles.metaGrid}>
          <View style={styles.metaCell}>
            <Text style={styles.metaCellLabel}>Period</Text>
            <Text style={styles.metaCellValue}>
              {formatDate(invoice.period_start) === formatDate(invoice.period_end)
                ? formatDate(invoice.period_start)
                : `${formatDate(invoice.period_start)} - ${formatDate(invoice.period_end)}`}
            </Text>
          </View>
          <View style={styles.metaCell}>
            <Text style={styles.metaCellLabel}>Due date</Text>
            <Text style={styles.metaCellValue}>
              {formatDate(invoice.due_date)}
            </Text>
          </View>
        </View>

        <View style={styles.table}>
          <View style={styles.tableHeaderRow}>
            <Text style={[styles.tableHeaderText, styles.colDate]}>Date</Text>
            <Text style={[styles.tableHeaderText, styles.colTime]}>Time</Text>
            <Text style={[styles.tableHeaderText, styles.colTitle]}>Class</Text>
            <Text style={[styles.tableHeaderText, styles.colHours]}>Duration</Text>
            <Text style={[styles.tableHeaderText, styles.colRate]}>Rate</Text>
            <Text style={[styles.tableHeaderText, styles.colAmount]}>Amount</Text>
          </View>
          {lineItems.map((item) => (
            <View key={item.id} style={styles.tableRow}>
              <Text style={[styles.tableCellText, styles.colDate]}>
                {formatDate(item.event_date, timeZone)}
              </Text>
              <Text style={[styles.tableCellText, styles.colTime]}>
                {formatTimeRange(item.event_date, item.hours, timeZone)}
              </Text>
              <Text style={[styles.tableCellText, styles.colTitle]}>
                {item.title}
              </Text>
              <Text style={[styles.tableCellText, styles.colHours]}>
                {Math.round(item.hours * 60)} min
              </Text>
              <Text style={[styles.tableCellText, styles.colRate]}>
                {formatCurrency(item.rate)}
                {item.compensation_type === 'hourly' ? '/h' : ''}
              </Text>
              <Text style={[styles.tableCellText, styles.colAmount]}>
                {formatCurrency(item.amount)}
              </Text>
            </View>
          ))}
        </View>

        <View style={styles.summary}>
          <View style={styles.summaryRow}>
            <Text style={styles.summaryLabel}>Subtotal</Text>
            <Text style={styles.summaryValue}>
              {formatCurrency(invoice.subtotal)}
            </Text>
          </View>
          {invoice.vat_rate != null && (
            <View style={styles.summaryRow}>
              <Text style={styles.summaryLabel}>
                VAT ({invoice.vat_rate}%)
              </Text>
              <Text style={styles.summaryValue}>
                {formatCurrency(invoice.vat_amount)}
              </Text>
            </View>
          )}
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Total</Text>
            <Text style={styles.totalValue}>
              {formatCurrency(invoice.total)}
            </Text>
          </View>
        </View>

        {(coach.iban ||
          coach.bankAccountName ||
          coach.bankName ||
          coach.bankAddress ||
          coach.bankPhone) && (
          <View style={styles.paymentDetails}>
            <Text style={styles.partyLabel}>Payment details</Text>
            {coach.bankAccountName && (
              <Text style={styles.partyLine}>
                Account holder: {coach.bankAccountName}
              </Text>
            )}
            {coach.bankName && (
              <Text style={styles.partyLine}>Bank: {coach.bankName}</Text>
            )}
            {coach.iban && (
              <Text style={styles.partyLine}>IBAN: {coach.iban}</Text>
            )}
            {coach.bankAddress && (
              <Text style={styles.partyLine}>Address: {coach.bankAddress}</Text>
            )}
            {coach.bankPhone && (
              <Text style={styles.partyLine}>Phone: {coach.bankPhone}</Text>
            )}
          </View>
        )}

        {invoice.notes && <Text style={styles.notes}>{invoice.notes}</Text>}

        <Text style={styles.footer}>
          {coach.fullName || coach.email}
          {coach.siret ? ` · SIRET ${coach.siret}` : ''} · Generated with
          FORCOACH
        </Text>
      </Page>
    </Document>
  );
}
