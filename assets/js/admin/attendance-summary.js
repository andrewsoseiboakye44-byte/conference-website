// ============================================================
// admin/attendance-summary.js — Shared daily attendance breakdown
// (Adults vs Children), day-to-day comparison, and counts-only export.
// ============================================================

import { supabase } from '../config.js';
import { escapeHtml, formatDate, showToast } from '../utils.js';

function toLocalDateKey(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function fetchAllCheckIns() {
  const PAGE_SIZE = 1000;
  let all = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from('check_ins')
      .select('adults, children, checked_in_by, checked_in_at')
      .order('checked_in_at', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) throw error;
    const rows = data || [];
    all = all.concat(rows);
    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  return all;
}

function buildScheduleLabelMap(conf) {
  const map = new Map();
  let scheduleDays = [];
  if (Array.isArray(conf?.schedule) && conf.schedule.length > 0) {
    scheduleDays = conf.schedule;
  } else if (typeof conf?.daily_time === 'string' && conf.daily_time.startsWith('{')) {
    try {
      const parsed = JSON.parse(conf.daily_time);
      if (Array.isArray(parsed.schedule)) scheduleDays = parsed.schedule;
    } catch {}
  }

  scheduleDays.forEach((day, idx) => {
    if (day?.date) {
      map.set(day.date, day.day_title ? `${day.day_title}` : `Day ${idx + 1}`);
    }
  });

  if (map.size === 0 && conf?.start_date && conf?.end_date) {
    let cur = new Date(`${conf.start_date}T12:00:00Z`);
    const end = new Date(`${conf.end_date}T12:00:00Z`);
    let dayNum = 1;
    while (cur <= end && dayNum <= 21) {
      map.set(cur.toISOString().split('T')[0], `Day ${dayNum}`);
      cur.setUTCDate(cur.getUTCDate() + 1);
      dayNum++;
    }
  }

  return map;
}

/**
 * Queries check-ins and aggregates separate Adult, Children, and Total counts per day.
 * When usherOnly=true, strictly includes check-ins recorded by usher accounts only.
 */
export async function fetchDailyAttendanceSummary(optionsOrRows = null) {
  const preloadedCheckIns = Array.isArray(optionsOrRows)
    ? optionsOrRows
    : (optionsOrRows?.preloadedCheckIns || null);
  const usherOnly = !Array.isArray(optionsOrRows) && Boolean(optionsOrRows?.usherOnly);

  const [rawCheckIns, confRes, ushersRes] = await Promise.all([
    preloadedCheckIns ? Promise.resolve(preloadedCheckIns) : fetchAllCheckIns(),
    supabase
      .from('conference_settings')
      .select('conference_name, start_date, end_date, schedule, daily_time')
      .limit(1)
      .maybeSingle(),
    usherOnly
      ? supabase.from('profiles').select('id').eq('role', 'usher')
      : Promise.resolve({ data: null }),
  ]);

  let checkIns = rawCheckIns || [];
  if (usherOnly) {
    const usherIds = new Set((ushersRes?.data || []).map((u) => u.id));
    checkIns = checkIns.filter((ci) => ci.checked_in_by && usherIds.has(ci.checked_in_by));
  }

  const conf = confRes?.data || null;
  const labelMap = buildScheduleLabelMap(conf);
  const byDate = new Map();

  for (const row of checkIns) {
    const dateKey = toLocalDateKey(row.checked_in_at);
    if (!dateKey) continue;
    const entry = byDate.get(dateKey) || { date: dateKey, adults: 0, children: 0, total: 0, entries: 0 };
    const a = Math.max(0, Number(row.adults ?? 0));
    const c = Math.max(0, Number(row.children ?? 0));
    entry.adults += a;
    entry.children += c;
    entry.total += a + c;
    entry.entries += 1;
    byDate.set(dateKey, entry);
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  let grandAdults = 0;
  let grandChildren = 0;
  let grandTotal = 0;
  let peakTotal = 0;

  const days = sortedDates.map((dateKey, idx) => {
    const item = byDate.get(dateKey);
    grandAdults += item.adults;
    grandChildren += item.children;
    grandTotal += item.total;
    if (item.total > peakTotal) peakTotal = item.total;

    const prev = idx > 0 ? byDate.get(sortedDates[idx - 1]) : null;
    const delta = prev ? item.total - prev.total : null;
    const pct = prev && prev.total > 0 ? Math.round(((item.total - prev.total) / prev.total) * 100) : null;

    return {
      dayLabel: labelMap.get(dateKey) || `Day ${idx + 1}`,
      date: dateKey,
      formattedDate: formatDate(`${dateKey}T12:00:00`),
      adults: item.adults,
      children: item.children,
      total: item.total,
      entries: item.entries,
      delta,
      pct,
    };
  });

  return {
    conferenceName: conf?.conference_name || 'Conference',
    days,
    peakTotal,
    grandAdults,
    grandChildren,
    grandTotal,
  };
}

/**
 * Renders the daily Adults vs Children breakdown & comparison rows into a <tbody>.
 */
export function renderDailyAttendanceTable(tbodyEl, summary) {
  if (!tbodyEl) return;

  if (!summary || summary.days.length === 0) {
    tbodyEl.innerHTML = '<tr><td colspan="5" style="text-align: center; color: #94A3B8; padding: 22px;">No daily attendance check-ins recorded yet. Totals appear here as ushers admit attendees.</td></tr>';
    return;
  }

  const peak = Math.max(1, summary.peakTotal);

  const dayRowsHtml = summary.days.map((d) => {
    const widthPct = Math.max(6, Math.round((d.total / peak) * 100));
    const adultShare = d.total > 0 ? Math.round((d.adults / d.total) * 100) : 100;
    const childShare = 100 - adultShare;

    let comparisonHtml = '<span class="badge" style="background: #F1F5F9; color: #475569;">Baseline Day</span>';
    if (d.delta !== null) {
      if (d.delta > 0) {
        comparisonHtml = `<span class="badge badge--yes"><i class="bi bi-arrow-up-right"></i> +${d.delta}${d.pct !== null ? ` (+${d.pct}%)` : ''}</span>`;
      } else if (d.delta < 0) {
        comparisonHtml = `<span class="badge" style="background: #FEF3C7; color: #B45309;"><i class="bi bi-arrow-down-right"></i> ${d.delta}${d.pct !== null ? ` (${d.pct}%)` : ''}</span>`;
      } else {
        comparisonHtml = '<span class="badge" style="background: #EFF6FF; color: #2563EB;">Same as prev day</span>';
      }
    }

    return `
      <tr class="daily-card-row">
        <td class="daily-cell-date" data-label="Program Day">
          <div style="font-weight: 800; color: #0F172A;">${escapeHtml(d.dayLabel)}</div>
          <div style="font-size: 0.78rem; color: #64748B;">${escapeHtml(d.formattedDate)}</div>
        </td>
        <td class="daily-cell-adults" data-label="Adults">
          <span class="badge" style="background: #EFF6FF; color: #1D4ED8; font-weight: 800; font-size: 0.88rem;">
            ${d.adults.toLocaleString()} Adults
          </span>
        </td>
        <td class="daily-cell-children" data-label="Children">
          <span class="badge" style="background: #FEF3C7; color: #92400E; font-weight: 800; font-size: 0.88rem;">
            ${d.children.toLocaleString()} Children
          </span>
        </td>
        <td class="daily-cell-total" data-label="Total Attendance">
          <div style="font-weight: 900; font-size: 1rem; color: #0F172A; margin-bottom: 4px;">
            ${d.total.toLocaleString()} Total
          </div>
          <div style="width: 100%; max-width: 150px; height: 6px; background: #E2E8F0; border-radius: 999px; overflow: hidden;" title="${adultShare}% Adults / ${childShare}% Children">
            <div style="width: ${widthPct}%; height: 100%; display: flex;">
              <div style="width: ${adultShare}%; background: #2563EB;"></div>
              <div style="width: ${childShare}%; background: #F59E0B;"></div>
            </div>
          </div>
        </td>
        <td class="daily-cell-compare" data-label="vs Prev Day">
          ${comparisonHtml}
        </td>
      </tr>
    `;
  }).join('');

  const avgPerDay = summary.days.length > 0 ? Math.round(summary.grandTotal / summary.days.length) : 0;

  const grandTotalRow = `
    <tr class="daily-card-row daily-card-row--total" style="background: #F8FAFC; border-top: 2px solid #CBD5E1;">
      <td class="daily-cell-date" data-label="Summary">
        <strong style="color: #0F172A;">Event Grand Total (${summary.days.length} day${summary.days.length === 1 ? '' : 's'})</strong>
      </td>
      <td class="daily-cell-adults" data-label="Total Adults">
        <strong style="color: #1D4ED8;">${summary.grandAdults.toLocaleString()} Adults</strong>
      </td>
      <td class="daily-cell-children" data-label="Total Children">
        <strong style="color: #92400E;">${summary.grandChildren.toLocaleString()} Children</strong>
      </td>
      <td class="daily-cell-total" data-label="Grand Total">
        <strong style="color: #047857; font-size: 1.05rem;">${summary.grandTotal.toLocaleString()} Total</strong>
      </td>
      <td class="daily-cell-compare" data-label="Daily Average">
        <span style="font-size: 0.82rem; font-weight: 700; color: #475569;">Avg ${avgPerDay.toLocaleString()} / day</span>
      </td>
    </tr>
  `;

  tbodyEl.innerHTML = dayRowsHtml + grandTotalRow;
}

function buildExportRows(summary) {
  const rows = summary.days.map((d) => ({
    'Program Day': d.dayLabel,
    'Date': d.date,
    'Adults': d.adults,
    'Children': d.children,
    'Total Attendance': d.total,
    'Change vs Previous Day': d.delta === null ? 'Baseline' : (d.delta >= 0 ? `+${d.delta}` : `${d.delta}`),
  }));

  rows.push({
    'Program Day': 'GRAND TOTAL',
    'Date': `${summary.days.length} day(s)`,
    'Adults': summary.grandAdults,
    'Children': summary.grandChildren,
    'Total Attendance': summary.grandTotal,
    'Change vs Previous Day': '',
  });

  return rows;
}

/**
 * Exports daily attendance counts ONLY (no names) to CSV.
 */
export function exportDailyAttendanceCountsCsv(summary) {
  if (!summary || summary.days.length === 0) {
    showToast('No attendance counts available to export yet.', 'info');
    return;
  }

  const rows = buildExportRows(summary);
  const headers = Object.keys(rows[0]);
  const csvLines = [
    headers.join(','),
    ...rows.map((r) =>
      headers.map((h) => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(',')
    ),
  ];

  const blob = new Blob([csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `daily_attendance_counts_${new Date().toISOString().split('T')[0]}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);

  showToast(`Exported ${summary.days.length} day(s) of attendance counts to CSV!`, 'success');
}

/**
 * Exports daily attendance counts ONLY (no names) to Excel (.xlsx).
 */
export async function exportDailyAttendanceCountsExcel(summary) {
  if (!summary || summary.days.length === 0) {
    showToast('No attendance counts available to export yet.', 'info');
    return;
  }

  const rows = buildExportRows(summary);

  try {
    const XLSX = await import('https://cdn.jsdelivr.net/npm/xlsx@0.18.5/+esm');
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Daily Attendance Counts');
    XLSX.writeFile(wb, `daily_attendance_counts_${new Date().toISOString().split('T')[0]}.xlsx`);
    showToast(`Exported ${summary.days.length} day(s) of attendance counts to Excel (.xlsx)!`, 'success');
  } catch (err) {
    console.warn('Excel export fallback to CSV:', err);
    exportDailyAttendanceCountsCsv(summary);
  }
}
