import type { SupabaseService } from '../supabase/supabase.service';

type Client = ReturnType<SupabaseService['getClient']>;

/**
 * Removes synced classes that the calendar no longer has, so a cancellation at
 * the source (Mindbody, bsport, Google...) also disappears from FORCOACH.
 *
 * Deliberately conservative, because a deleted class can't be brought back:
 * - Only upcoming classes are removed when they simply vanish from the feed.
 *   Past classes are the coach's earnings history, and many feeds drop old
 *   entries on their own.
 * - A class the feed explicitly marks as cancelled is removed even if it's in
 *   the past (within the sync window), since it was never taught.
 * - A class that's on an invoice is never removed.
 * - Nothing is removed when the feed came back empty: that's far more likely
 *   an outage at the source than a coach whose every class was cancelled.
 */
export async function removeStaleSyncedEvents(
  client: Client,
  opts: {
    userId: string;
    source: 'ics' | 'google_calendar';
    /** Limit to the classes this ICS feed created. */
    icsFeedId?: string;
    /** UIDs of every live (non-cancelled) class currently in the feed. */
    liveIds: Set<string>;
    /** UIDs the feed explicitly marks as cancelled. */
    cancelledIds: Set<string>;
    windowStart: Date;
    windowEnd: Date;
    now?: Date;
  },
): Promise<number> {
  if (opts.liveIds.size === 0) return 0;
  const now = opts.now ?? new Date();

  let query = client
    .from('events')
    .select('id, external_id, start_time')
    .eq('user_id', opts.userId)
    .eq('source', opts.source)
    .gte('start_time', opts.windowStart.toISOString())
    .lte('start_time', opts.windowEnd.toISOString());
  if (opts.icsFeedId) query = query.eq('ics_feed_id', opts.icsFeedId);
  const { data: rows, error } = await query;
  if (error) throw error;

  const stale = (rows ?? []).filter((row) => {
    if (!row.external_id || opts.liveIds.has(row.external_id)) return false;
    if (opts.cancelledIds.has(row.external_id)) return true;
    return new Date(row.start_time).getTime() > now.getTime();
  });
  if (stale.length === 0) return 0;

  const invoiced = new Set<string>();
  for (const ids of chunks(stale.map((r) => r.id), 200)) {
    const { data, error: lineError } = await client
      .from('invoice_line_items')
      .select('event_id')
      .in('event_id', ids);
    if (lineError) throw lineError;
    for (const line of data ?? []) if (line.event_id) invoiced.add(line.event_id);
  }

  const toDelete = stale.map((r) => r.id).filter((id) => !invoiced.has(id));
  for (const ids of chunks(toDelete, 200)) {
    const { error: deleteError } = await client
      .from('events')
      .delete()
      .in('id', ids);
    if (deleteError) throw deleteError;
  }
  return toDelete.length;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
