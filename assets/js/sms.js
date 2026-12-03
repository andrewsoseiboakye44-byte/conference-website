// ============================================================
// sms.js — Universal SMS Gateway Engine & Dispatcher.
// Dispatches SMS through protected server-side endpoints (/api/send-sms
// on Vercel or local PHP proxy / Supabase Edge Functions) so provider
// API keys never touch public or usher browsers.
// ============================================================

import { supabase } from './config.js';
import { formatPhoneNumber } from './utils.js';

const LEGACY_GATEWAY_LOCAL_STORAGE_KEY = 'conf_active_sms_gateway_v1';

// Scrub any previously cached plaintext gateway credentials from browser storage.
try {
  localStorage.removeItem(LEGACY_GATEWAY_LOCAL_STORAGE_KEY);
} catch {}

function normalizeGatewayData(raw) {
  if (!raw) return null;
  let provider = (raw.provider || '').toLowerCase().trim();
  const endpoint = (raw.endpoint_url || '').trim();

  if (endpoint.startsWith('provider:')) {
    provider = endpoint.slice(9).toLowerCase().trim();
  }

  if ((!provider || provider === 'custom') && (!endpoint || !endpoint.startsWith('http'))) {
    provider = 'mnotify';
  }

  const realEndpoint = endpoint.startsWith('http') ? endpoint : null;
  const apiKey = (raw.api_key || raw.api_key_encrypted || '').trim();
  const apiSecret = (raw.api_secret || raw.api_secret_encrypted || '').trim();
  const senderId = (raw.sender_id || 'CONFERENCE').trim();

  return {
    ...raw,
    provider,
    api_key: apiKey,
    api_secret: apiSecret,
    endpoint_url: realEndpoint,
    sender_id: senderId,
  };
}

/**
 * Retrieves the currently active SMS gateway settings (Admin-only via RLS).
 * Returns null for public visitors and non-admin sessions.
 */
export async function getActiveGateway() {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData?.session?.access_token) {
      return null;
    }

    const { data, error } = await supabase
      .from('sms_gateway_settings')
      .select('*')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    if (!error && data && (data.api_key_encrypted || data.api_key)) {
      const gw = normalizeGatewayData(data);
      if (gw?.api_key) return gw;
    }
  } catch (err) {
    console.warn('sms_gateway_settings query note:', err);
  }

  return null;
}

export function saveLocalGatewayConfig() {
  try {
    localStorage.removeItem(LEGACY_GATEWAY_LOCAL_STORAGE_KEY);
  } catch {}
}

export function getLocalGatewayConfig() {
  return null;
}

/**
 * Calls Vercel serverless /api/send-sms (or local XAMPP PHP / Supabase Edge fallback)
 * attaching the caller's Supabase JWT when authenticated.
 */
async function callServerProxy(payload) {
  let lastError = null;
  let accessToken = '';

  try {
    const { data: sessionData } = await supabase.auth.getSession();
    accessToken = sessionData?.session?.access_token || '';
  } catch {}

  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  // 1. Primary Vercel Serverless endpoint
  try {
    let fnRes = await fetch('/api/send-sms', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    // If session token just expired, refresh session once and retry
    if (fnRes.status === 401 && accessToken) {
      try {
        const { data: refreshed } = await supabase.auth.refreshSession();
        const freshToken = refreshed?.session?.access_token || '';
        if (freshToken && freshToken !== accessToken) {
          accessToken = freshToken;
          headers.Authorization = `Bearer ${freshToken}`;
          fnRes = await fetch('/api/send-sms', {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
          });
        }
      } catch {}
    }

    if (fnRes.status !== 404 && fnRes.status !== 405) {
      const json = await fnRes.json().catch(() => null);
      if (!fnRes.ok || (json && json.ok === false)) {
        throw new Error(json?.error || `SMS gateway dispatch failed (HTTP ${fnRes.status})`);
      }
      return { ok: true, data: json };
    }
  } catch (err) {
    lastError = err;
    if (err.message && !err.message.includes('404') && !err.message.includes('Failed to fetch')) {
      throw err;
    }
  }

  // 2. Try local PHP proxy (for local Apache / XAMPP dev environments)
  const phpCandidates = [
    new URL('api-php/send-sms.php', window.location.href).href,
    '/conference-website/api-php/send-sms.php',
    '/api-php/send-sms.php',
  ];

  for (const phpUrl of phpCandidates) {
    try {
      const phpRes = await fetch(phpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (phpRes.status !== 404) {
        const json = await phpRes.json().catch(() => null);
        if (!phpRes.ok || (json && json.ok === false)) {
          throw new Error(json?.error || `Local SMS proxy failed (HTTP ${phpRes.status})`);
        }
        return { ok: true, data: json };
      }
    } catch (err) {
      lastError = err;
      if (err.message && !err.message.includes('404') && !err.message.includes('Failed to fetch')) {
        throw err;
      }
    }
  }

  // 3. Supabase Edge Function fallback when available
  if (payload.action === 'test') {
    try {
      const fnRes = await supabase.functions.invoke('test-sms', { body: { phone: payload.phone } });
      if (!fnRes.error && fnRes.data) {
        return { ok: true, data: fnRes.data };
      }
      if (fnRes.error?.message) {
        lastError = new Error(fnRes.error.message);
      }
    } catch (e) {
      lastError = e;
    }
  } else if (payload.campaign_type === 'auto_confirmation' && payload.registrant_id) {
    try {
      const fnRes = await supabase.functions.invoke('send-sms', {
        body: { type: 'confirmation', registrant_id: payload.registrant_id },
      });
      if (!fnRes.error && fnRes.data && fnRes.data.status !== 'failed') {
        return { ok: true, data: fnRes.data };
      }
    } catch (e) {
      lastError = e;
    }
  }

  throw lastError || new Error('Unable to connect to SMS API. Please check your network and gateway configuration.');
}

/**
 * Admin-only CORS browser fallback when running purely static local dev without Vercel/PHP proxy.
 */
async function directAdminBrowserFallback({ phone, message, gateway }) {
  let provider = (gateway.provider || 'mnotify').toLowerCase().trim();
  if (gateway.endpoint_url && gateway.endpoint_url.startsWith('provider:')) {
    provider = gateway.endpoint_url.slice(9).toLowerCase().trim();
  }
  const apiKey = (gateway.api_key || '').trim();
  const senderId = (gateway.sender_id || 'CONFERENCE').trim();

  if (provider === 'arkesel') {
    try {
      const res = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sender: senderId, message, recipients: [phone] }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.status !== 'error') return { ok: true, data };
    } catch {}

    const v1Url = `https://sms.arkesel.com/sms/api?action=send-sms&api_key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(phone)}&from=${encodeURIComponent(senderId)}&sms=${encodeURIComponent(message)}`;
    const v1Res = await fetch(v1Url);
    const v1Data = await v1Res.json().catch(() => null);
    if (v1Res.ok && v1Data && (v1Data.code === 'ok' || v1Data.code === '100' || v1Data.code === 100)) {
      return { ok: true, data: v1Data };
    }
    throw new Error(v1Data?.message || 'Arkesel dispatch failed');
  }

  if (provider === 'mnotify' || provider === 'custom') {
    if (provider === 'custom' && gateway.endpoint_url && gateway.endpoint_url.startsWith('http')) {
      const finalUrl = gateway.endpoint_url
        .replace('{API_KEY}', encodeURIComponent(apiKey))
        .replace('{SENDER_ID}', encodeURIComponent(senderId))
        .replace('{TO}', encodeURIComponent(phone))
        .replace('{MESSAGE}', encodeURIComponent(message));

      const res = await fetch(finalUrl);
      const data = await res.json().catch(() => null);
      if (res.ok && (!data || (data.status !== 'error' && data.ok !== false))) {
        return { ok: true, data: data || { ok: true } };
      }
      throw new Error(data?.message || data?.error || `Custom gateway HTTP ${res.status}`);
    }

    const mnotifyPhone = (phone.startsWith('233') && phone.length === 12) ? '0' + phone.slice(3) : phone;
    let v2Error = null;
    try {
      const v2Url = `https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(v2Url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: [mnotifyPhone], sender: senderId, message, is_schedule: false }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && (data.status === 'success' || data.code === '1000' || data.code === 1000)) {
        return { ok: true, data };
      }
      if (data && (data.error || data.message)) {
        v2Error = data.error || data.message;
      }
    } catch (e) {
      v2Error = e.message;
    }

    const v1Url = `https://apps.mnotify.net/smsapi?key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(mnotifyPhone)}&msg=${encodeURIComponent(message)}&sender_id=${encodeURIComponent(senderId)}`;
    const v1Res = await fetch(v1Url);
    const v1Data = await v1Res.json().catch(() => null);
    if (v1Res.ok && v1Data && (!v1Data.status || v1Data.status === 'success' || v1Data.code === '1000' || v1Data.code === 1000)) {
      return { ok: true, data: v1Data };
    }
    throw new Error(v1Data?.message || v1Data?.error || v2Error || 'mNotify dispatch failed');
  }

  throw new Error(`Direct browser dispatch is not supported for ${provider}. Use Vercel /api/send-sms.`);
}

/**
 * Universal SMS Dispatcher.
 * Always dispatches through protected server proxy first so API keys stay server-side.
 */
export async function dispatchDirectSms({
  phone,
  message,
  gateway = null,
  campaignType = 'manual_send',
  action = 'send',
  fullName = '',
  registrantId = null,
}) {
  const normalizedPhone = formatPhoneNumber(phone);

  try {
    await callServerProxy({
      action,
      phone: normalizedPhone,
      message,
      full_name: fullName,
      registrant_id: registrantId,
      gateway: gateway && gateway.api_key ? gateway : null,
      campaign_type: campaignType,
    });
    return { status: 'sent', errorMessage: null };
  } catch (proxyErr) {
    // Only Admins running local static dev (when server proxy is unavailable) may use direct CORS fallback.
    const adminGw = (gateway && gateway.api_key) ? gateway : await getActiveGateway();
    const isProxyUnavailable = !proxyErr?.message ||
      proxyErr.message.includes('Unable to connect') ||
      proxyErr.message.includes('Failed to fetch') ||
      proxyErr.message.includes('404');

    if (adminGw?.api_key && isProxyUnavailable) {
      const provider = (adminGw.provider || 'mnotify').toLowerCase().trim();
      const canFallback = provider === 'mnotify' || provider === 'arkesel' || (provider === 'custom' && adminGw.endpoint_url?.startsWith('http'));
      if (canFallback) {
        let status = 'sent';
        let errorMessage = null;
        try {
          await directAdminBrowserFallback({ phone: normalizedPhone, message, gateway: adminGw });
        } catch (directErr) {
          status = 'failed';
          errorMessage = directErr.message || 'SMS dispatch failed';
        }

        try {
          const { data: userRes } = await supabase.auth.getUser();
          await supabase.from('sms_logs').insert({
            recipient_phone: normalizedPhone,
            message,
            campaign_type: campaignType,
            status,
            provider,
            error_message: errorMessage,
            sent_by: userRes?.user?.id || null,
            sent_at: new Date().toISOString(),
          });
        } catch {}

        return { status, errorMessage };
      }
    }

    return {
      status: 'failed',
      errorMessage: proxyErr?.message || 'SMS dispatch failed.',
    };
  }
}

/**
 * Sends a one-off test SMS (Admin-only).
 */
export async function sendTestSms(phone, gatewayOverride = null) {
  const gw = gatewayOverride || await getActiveGateway();
  const res = await dispatchDirectSms({
    phone,
    message: `Test SMS from ${gw?.sender_id || 'Conference Gateway'}! Your gateway credentials are functioning properly.`,
    gateway: gatewayOverride || null,
    campaignType: 'test_sms',
    action: 'test',
  });

  if (res.status === 'failed') {
    return { error: { message: res.errorMessage || 'Failed to dispatch test SMS' } };
  }

  return { data: { ok: true }, error: null };
}

/**
 * Dispatches registration confirmation SMS via protected server endpoint.
 */
export async function sendRegistrationConfirmationSms({ fullName, phone, registrantId = null }) {
  if (!phone) return { status: 'failed', errorMessage: 'No phone number provided' };

  const cleanName = (fullName || 'there').trim();
  return dispatchDirectSms({
    phone,
    message: '',
    fullName: cleanName,
    registrantId,
    campaignType: 'auto_confirmation',
    action: 'confirmation',
  });
}

async function fetchAllPhonesFromTable(table, selectCols) {
  const PAGE_SIZE = 1000;
  let all = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase.from(table).select(selectCols).range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const rows = data || [];
    all = all.concat(rows);
    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return all;
}

function getNormalizedPhoneKey(raw) {
  if (!raw) return '';
  const digits = formatPhoneNumber(raw).replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : digits;
}

export async function sendCampaign(campaignType, extra = {}) {
  const message = extra.message || 'Conference notification from your church.';
  const targetAudience = extra.target_audience || 'registrants';

  let recipients = [];
  const invitationIdsByPhone = new Map();

  try {
    if (targetAudience === 'unregistered_invited') {
      const [regs, invs] = await Promise.all([
        fetchAllPhonesFromTable('registrants', 'contact_phone'),
        fetchAllPhonesFromTable('invitations', 'id, contact_phone, converted'),
      ]);

      const regKeys = new Set();
      regs.forEach((r) => {
        const k = getNormalizedPhoneKey(r.contact_phone);
        if (k) regKeys.add(k);
      });

      const targetMap = new Map();
      invs.forEach((i) => {
        if (!i.contact_phone || i.converted) return;
        const key = getNormalizedPhoneKey(i.contact_phone);
        if (!key || regKeys.has(key)) return;
        if (!targetMap.has(key)) {
          targetMap.set(key, i.contact_phone.trim());
        }
        if (i.id) {
          const list = invitationIdsByPhone.get(i.contact_phone.trim()) || [];
          list.push(i.id);
          invitationIdsByPhone.set(i.contact_phone.trim(), list);
        }
      });

      recipients = Array.from(targetMap.values());
    } else if (targetAudience === 'all_saved_and_registered') {
      const [regs, invs] = await Promise.all([
        fetchAllPhonesFromTable('registrants', 'contact_phone'),
        fetchAllPhonesFromTable('invitations', 'contact_phone'),
      ]);
      const set = new Set();
      regs.forEach((r) => r.contact_phone && set.add(r.contact_phone.trim()));
      invs.forEach((i) => i.contact_phone && set.add(i.contact_phone.trim()));
      recipients = Array.from(set);
    } else {
      const regs = await fetchAllPhonesFromTable('registrants', 'contact_phone');
      recipients = regs.map((r) => r.contact_phone).filter(Boolean);
    }
  } catch (fetchErr) {
    console.error('Error fetching recipient contacts for broadcast:', fetchErr);
    return { error: fetchErr };
  }

  if (recipients.length === 0) {
    return {
      error: {
        message: targetAudience === 'unregistered_invited'
          ? 'No unregistered invited contacts found in the database.'
          : 'No contacts found for this audience group. Please add registrants or invite contacts first.',
      },
    };
  }

  let sent = 0;
  let failed = 0;
  let lastError = null;
  const sentInvitationIds = [];

  for (const phone of recipients) {
    const result = await dispatchDirectSms({
      phone,
      message,
      gateway: null,
      campaignType,
    });
    if (result.status === 'sent') {
      sent++;
      const ids = invitationIdsByPhone.get(phone);
      if (ids && ids.length) sentInvitationIds.push(...ids);
    } else {
      failed++;
      lastError = result.errorMessage;
    }
  }

  if (sentInvitationIds.length > 0) {
    const nowIso = new Date().toISOString();
    for (let i = 0; i < sentInvitationIds.length; i += 100) {
      await supabase
        .from('invitations')
        .update({ sms_sent: true, sms_sent_at: nowIso })
        .in('id', sentInvitationIds.slice(i, i + 100))
        .catch(() => { });
    }
  }

  if (sent === 0 && failed > 0) {
    return {
      error: { message: `All ${failed} messages failed to dispatch: ${lastError || 'Check provider credentials and balance.'}` },
    };
  }

  return { data: { sent, failed, total: recipients.length }, error: null };
}

export async function fetchSmsLogs(limit = 60) {
  return supabase
    .from('sms_logs')
    .select('*')
    .order('sent_at', { ascending: false })
    .limit(limit);
}
