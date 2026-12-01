// ============================================================
// sms.js — Universal SMS Gateway Engine & Dispatcher.
// Supports Africa's Talking, Hubtel, Arkesel, mNotify, Twilio,
// Vonage, and any Custom Gateway HTTP API.
// Eliminates browser CORS issues using serverless & server proxies
// with complete fallback and comprehensive audit logging.
// ============================================================

import { supabase } from './config.js';
import { formatPhoneNumber } from './utils.js';

const GATEWAY_LOCAL_STORAGE_KEY = 'conf_active_sms_gateway_v1';

/**
 * Normalizes raw gateway record from any data source into a consistent shape.
 */
function normalizeGatewayData(raw, cached = null) {
  if (!raw) return null;
  let provider = (raw.provider || '').toLowerCase().trim();
  const endpoint = (raw.endpoint_url || '').trim();

  if (endpoint.startsWith('provider:')) {
    provider = endpoint.slice(9).toLowerCase().trim();
  } else if (cached?.provider && cached.provider !== 'custom') {
    provider = cached.provider.toLowerCase().trim();
  }

  if ((!provider || provider === 'custom') && (!endpoint || !endpoint.startsWith('http'))) {
    provider = 'mnotify';
  }

  const realEndpoint = (cached?.endpoint_url && cached.endpoint_url.startsWith('http'))
    ? cached.endpoint_url
    : (endpoint.startsWith('http') ? endpoint : null);

  const apiKey = (raw.api_key || raw.api_key_encrypted || cached?.api_key || '').trim();
  const apiSecret = (raw.api_secret || raw.api_secret_encrypted || cached?.api_secret || '').trim();
  const senderId = (raw.sender_id || cached?.sender_id || 'CONFERENCE').trim();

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
 * Retrieves the currently active SMS gateway settings.
 * Resilient multi-tier lookup:
 * 1. Supabase sms_gateway_settings table (admin or public select after migration 015)
 * 2. Supabase RPC get_active_sms_gateway_for_dispatch (security definer)
 * 3. Public conference_settings daily_time.sms_gateway (accessible to all public attendees)
 * 4. Local browser storage cache fallback
 */
export async function getActiveGateway() {
  const cached = getLocalGatewayConfig();

  // Tier 1: Query sms_gateway_settings table directly
  try {
    const { data, error } = await supabase
      .from('sms_gateway_settings')
      .select('*')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();

    if (!error && data && (data.api_key_encrypted || data.api_key)) {
      const gw = normalizeGatewayData(data, cached);
      if (gw.api_key) {
        saveLocalGatewayConfig(gw);
        return gw;
      }
    }
  } catch (err) {
    console.warn('sms_gateway_settings query note:', err);
  }

  // Tier 2: Query security definer RPC function
  try {
    const { data: rpcData, error: rpcError } = await supabase.rpc('get_active_sms_gateway_for_dispatch');
    if (!rpcError && rpcData) {
      const parsedRpc = typeof rpcData === 'string' ? JSON.parse(rpcData) : rpcData;
      if (parsedRpc?.api_key || parsedRpc?.api_key_encrypted) {
        const gw = normalizeGatewayData(parsedRpc, cached);
        if (gw.api_key) {
          saveLocalGatewayConfig(gw);
          return gw;
        }
      }
    }
  } catch (rpcErr) {
    // RPC may not exist if migration 015 has not been executed yet
  }

  // Tier 3: Query public conference_settings (daily_time.sms_gateway)
  // This is 100% readable by all anonymous visitors on index.html
  try {
    const { data: confData, error: confError } = await supabase
      .from('conference_settings')
      .select('daily_time')
      .limit(1)
      .maybeSingle();

    if (!confError && confData?.daily_time) {
      let parsedTime = {};
      try {
        parsedTime = typeof confData.daily_time === 'string'
          ? JSON.parse(confData.daily_time)
          : confData.daily_time;
      } catch { }

      const syncGw = parsedTime?.sms_gateway;
      if (syncGw && (syncGw.api_key || syncGw.api_key_encrypted)) {
        const gw = normalizeGatewayData({
          provider: syncGw.provider,
          sender_id: syncGw.sender_id,
          api_key: syncGw.api_key || syncGw.api_key_encrypted,
          api_secret: syncGw.api_secret || syncGw.api_secret_encrypted,
          endpoint_url: syncGw.endpoint_url,
          is_active: true,
        }, cached);

        if (gw.api_key) {
          saveLocalGatewayConfig(gw);
          return gw;
        }
      }
    }
  } catch (confErr) {
    console.warn('conference_settings gateway check note:', confErr);
  }

  // Tier 4: Browser localStorage cache fallback
  if (cached && cached.api_key) {
    return normalizeGatewayData(cached, null);
  }

  return null;
}

/**
 * Saves active gateway configuration locally and in database
 */
export function saveLocalGatewayConfig(config) {
  try {
    localStorage.setItem(GATEWAY_LOCAL_STORAGE_KEY, JSON.stringify(config));
  } catch (e) {
    console.warn('Failed to save gateway to localStorage:', e);
  }
}

export function getLocalGatewayConfig() {
  try {
    const raw = localStorage.getItem(GATEWAY_LOCAL_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Calls backend server proxy (Netlify Function or PHP proxy)
 * to execute SMS dispatch from server-side without CORS limitations.
 */
async function callServerProxy(payload) {
  let lastError = null;

  // 1. Try Vercel / Netlify Functions endpoints
  const serverlessCandidates = ['/api/send-sms', '/.netlify/functions/send-sms'];
  for (const fnUrl of serverlessCandidates) {
    try {
      const fnRes = await fetch(fnUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (fnRes.status !== 404) {
        const json = await fnRes.json().catch(() => null);
        if (!fnRes.ok || (json && json.ok === false)) {
          throw new Error(json?.error || `SMS gateway dispatch failed (HTTP ${fnRes.status})`);
        }
        return { ok: true, data: json };
      }
    } catch (err) {
      lastError = err;
      if (err.message && !err.message.includes('404') && !err.message.includes('Failed to fetch')) {
        throw err; // Real provider error returned by proxy
      }
    }
  }

  // 2. Try PHP proxy (for local Apache / XAMPP environments)
  const phpCandidates = [
    new URL('api-php/send-sms.php', window.location.href).href,
    '/conference-website/api-php/send-sms.php',
    '/api-php/send-sms.php',
    new URL('api/send-sms.php', window.location.href).href,
    '/conference-website/api/send-sms.php',
    '/api/send-sms.php',
  ];

  for (const phpUrl of phpCandidates) {
    try {
      const phpRes = await fetch(phpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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

  // 3. Try Supabase Edge Function test-sms / send-sms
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
  }

  throw lastError || new Error('Unable to connect to SMS proxy. Please check your network and gateway configuration.');
}

/**
 * Direct browser fallback for providers that allow browser CORS (e.g. Arkesel, mNotify)
 */
async function directBrowserDispatch({ phone, message, gateway }) {
  let provider = (gateway.provider || 'mnotify').toLowerCase().trim();
  if (gateway.endpoint_url && gateway.endpoint_url.startsWith('provider:')) {
    provider = gateway.endpoint_url.slice(9).toLowerCase().trim();
  }
  const apiKey = (gateway.api_key || '').trim();
  const senderId = (gateway.sender_id || 'CONFERENCE').trim();

  if (provider === 'arkesel') {
    // 1. Try v2 JSON API
    try {
      const res = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: senderId,
          message: message,
          recipients: [phone],
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.status !== 'error') return { ok: true, data };
    } catch { }

    // 2. Try v1 Query API
    const v1Url = `https://sms.arkesel.com/sms/api?action=send-sms&api_key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(phone)}&from=${encodeURIComponent(senderId)}&sms=${encodeURIComponent(message)}`;
    const v1Res = await fetch(v1Url);
    const v1Data = await v1Res.json().catch(() => null);
    if (v1Res.ok && v1Data && (v1Data.code === 'ok' || v1Data.code === '100' || v1Data.code === 100)) {
      return { ok: true, data: v1Data };
    }
    throw new Error(v1Data?.message || 'Arkesel dispatch failed');
  }

  if (provider === 'mnotify' || provider === 'custom') {
    // If it's custom and has an actual HTTP endpoint URL, fetch that URL directly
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

    // Default to mNotify dispatch (Ghana standard)
    const mnotifyPhone = (phone.startsWith('233') && phone.length === 12)
      ? '0' + phone.slice(3)
      : phone;

    let v2Error = null;

    // 1. Try v2 quick API with ?key= query parameter
    try {
      const v2Url = `https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(v2Url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: [mnotifyPhone],
          sender: senderId,
          message: message,
          is_schedule: false,
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && (data.status === 'success' || data.code === '1000' || data.code === 1000)) {
        return { ok: true, data };
      }
      if (data && (data.error || data.message)) {
        v2Error = data.error || data.message;
        if (!v2Error.toLowerCase().includes('server') && !v2Error.toLowerCase().includes('fail')) {
          throw new Error(v2Error);
        }
      }
    } catch (e) {
      if (e.message && !e.message.toLowerCase().includes('fetch')) throw e;
      v2Error = e.message;
    }

    // 2. Fallback: Try v1 Query API
    try {
      const v1Url = `https://apps.mnotify.net/smsapi?key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(mnotifyPhone)}&msg=${encodeURIComponent(message)}&sender_id=${encodeURIComponent(senderId)}`;
      const v1Res = await fetch(v1Url);
      const v1Data = await v1Res.json().catch(() => null);
      if (v1Res.ok && v1Data && (!v1Data.status || v1Data.status === 'success' || v1Data.code === '1000' || v1Data.code === 1000)) {
        return { ok: true, data: v1Data };
      }
      throw new Error(v1Data?.message || v1Data?.error || v2Error || 'mNotify dispatch failed');
    } catch (v1Err) {
      throw new Error(v1Err.message || v2Error || 'mNotify dispatch failed');
    }
  }

  throw new Error(`Direct browser dispatch is not supported for ${provider}. Use server proxy.`);
}

/**
 * Universal SMS Dispatcher.
 * Dispatches via direct browser API (for CORS-enabled providers) or
 * server-side proxies to prevent CORS blocks and ensure instant delivery.
 * Logs results to Supabase sms_logs table.
 */
export async function dispatchDirectSms({
  phone,
  message,
  gateway = null,
  campaignType = 'manual_send',
  action = 'send',
}) {
  const normalizedPhone = formatPhoneNumber(phone);
  const gw = gateway || await getActiveGateway();

  if (!gw || !gw.api_key) {
    // If client browser does not have direct access to gateway credentials,
    // forward to backend proxy (Vercel / Netlify / PHP) which resolves gateway server-side
    try {
      await callServerProxy({
        action,
        phone: normalizedPhone,
        message,
        gateway: null,
        campaign_type: campaignType,
      });
      return { status: 'sent', errorMessage: null };
    } catch (proxyErr) {
      console.warn('Backend proxy dispatch error:', proxyErr);
      return {
        status: 'failed',
        errorMessage: proxyErr.message || 'No active SMS gateway configured. Please check SMS settings.',
      };
    }
  }

  let provider = (gw.provider || '').toLowerCase().trim();
  if (gw.endpoint_url && gw.endpoint_url.startsWith('provider:')) {
    provider = gw.endpoint_url.slice(9).toLowerCase().trim();
  } else if ((!provider || provider === 'custom') && (!gw.endpoint_url || !gw.endpoint_url.startsWith('http'))) {
    provider = 'mnotify';
  }

  const effectiveGw = { ...gw, provider };
  let status = 'sent';
  let errorMessage = null;

  // Direct browser dispatch works cleanly for mNotify, Arkesel, and Custom HTTP endpoints
  const isDirectCandidate = provider === 'mnotify' || provider === 'arkesel' || (provider === 'custom' && gw.endpoint_url?.startsWith('http'));

  if (isDirectCandidate) {
    try {
      await directBrowserDispatch({
        phone: normalizedPhone,
        message,
        gateway: effectiveGw,
      });
      status = 'sent';
    } catch (directErr) {
      console.warn('Direct browser dispatch attempt returned:', directErr.message);
      const isExplicitProviderError = directErr.message &&
        !directErr.message.toLowerCase().includes('fetch') &&
        !directErr.message.toLowerCase().includes('network') &&
        !directErr.message.toLowerCase().includes('failed');

      // Attempt proxy fallback
      try {
        await callServerProxy({
          action,
          phone: normalizedPhone,
          message,
          gateway: effectiveGw,
          campaign_type: campaignType,
        });
        status = 'sent';
      } catch (proxyErr) {
        status = 'failed';
        errorMessage = (isExplicitProviderError ? directErr.message : null) || proxyErr.message || directErr.message || 'SMS dispatch failed';
      }
    }
  } else {
    // Other providers (Hubtel, Africa's Talking, Twilio, Vonage) run via server proxy
    try {
      await callServerProxy({
        action,
        phone: normalizedPhone,
        message,
        gateway: effectiveGw,
        campaign_type: campaignType,
      });
      status = 'sent';
    } catch (proxyErr) {
      // Emergency fallback to direct browser dispatch
      try {
        await directBrowserDispatch({
          phone: normalizedPhone,
          message,
          gateway: effectiveGw,
        });
        status = 'sent';
      } catch (directErr) {
        status = 'failed';
        errorMessage = proxyErr.message || directErr.message || 'SMS dispatch failed';
      }
    }
  }

  // Client-side audit log fallback into Supabase sms_logs table
  try {
    const { data: userRes } = await supabase.auth.getUser();
    await supabase.from('sms_logs').insert({
      recipient_phone: normalizedPhone,
      message,
      campaign_type: campaignType,
      status,
      provider: effectiveGw.provider || 'custom',
      error_message: errorMessage,
      sent_by: userRes?.user?.id || null,
      sent_at: new Date().toISOString(),
    });
  } catch (logErr) {
    console.warn('Could not write log to sms_logs:', logErr);
  }

  return { status, errorMessage };
}

/**
 * Sends a one-off test SMS to verify gateway credentials.
 * Supports passing a temporary gateway config directly (e.g. from unsaved form).
 */
export async function sendTestSms(phone, gatewayOverride = null) {
  const gw = gatewayOverride || await getActiveGateway();
  if (!gw || !gw.api_key) {
    return {
      error: { message: 'No active gateway configured. Please enter your API Key first.' },
    };
  }

  const res = await dispatchDirectSms({
    phone,
    message: `Test SMS from ${gw.sender_id || 'Conference Gateway'}! Your gateway credentials are functioning properly.`,
    gateway: gw,
    campaignType: 'test_sms',
    action: 'test',
  });

  if (res.status === 'failed') {
    return { error: { message: res.errorMessage || 'Failed to dispatch test SMS' } };
  }

  return { data: { ok: true }, error: null };
}

/**
 * Helper to dispatch registration confirmation SMS to newly registered attendee.
 */
export async function sendRegistrationConfirmationSms({ fullName, phone, registrantId = null }) {
  if (!phone) return { status: 'failed', errorMessage: 'No phone number provided' };

  // Fetch conference title and venue from settings if available
  let confName = 'the Annual Conference';
  let venue = '';
  try {
    const { data } = await supabase
      .from('conference_settings')
      .select('conference_name, venue')
      .limit(1)
      .maybeSingle();
    if (data?.conference_name) confName = data.conference_name.trim();
    if (data?.venue) venue = data.venue.trim();
  } catch { }

  const cleanName = (fullName || 'there').trim();
  const cleanVenue = venue ? (venue.length > 40 ? venue.slice(0, 37) + '…' : venue) : '';

  let msg = `Hi ${cleanName}, your registration for ${confName} is confirmed!`;
  if (cleanVenue) {
    msg += ` Venue: ${cleanVenue}.`;
  }
  msg += ` Present your name or pass at the entrance. See you there!`;

  return dispatchDirectSms({
    phone,
    message: msg,
    campaignType: 'auto_confirmation',
    action: 'send',
  });
}

/**
 * Triggers a campaign send to all targeted contacts with detailed progress.
 */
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
  const gw = await getActiveGateway();
  if (!gw || !gw.api_key) {
    return {
      error: { message: 'No active SMS Gateway configured. Please save your API Key in SMS Gateway settings.' },
    };
  }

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
      gateway: gw,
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
        .catch(() => {});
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
