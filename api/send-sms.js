// ============================================================
// Vercel Serverless Function: api/send-sms.js
// Server-side SMS dispatcher with strict role & abuse controls:
// - Admin JWT required for test SMS, broadcasts, invites & gateway overrides
// - Active Admin/Usher JWT or verified recent registration required for
//   auto_confirmation SMS (using server-built template only)
// ============================================================

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://rhdqrocagrkogbztwpmg.supabase.co').trim();
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || 'sb_publishable_rmQ97GXrUaGcsGIIFrdUeg_zj_5gfeI').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const ALLOWED_CAMPAIGNS = new Set([
  'auto_confirmation',
  'save_the_date_alert',
  'pre_event_reminder',
  'livestream_alert',
  'post_event_thank_you',
  'invite_contacts',
  'manual_send',
  'test_sms',
]);

// Best-effort in-memory sliding window rate limiters per serverless container
const ipWindowMap = new Map();
const phoneWindowMap = new Map();

function checkRateLimit(map, key, maxRequests, windowMs) {
  if (!key) return true;
  const now = Date.now();
  const entry = map.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    map.set(key, { count: 1, windowStart: now });
    // Prevent unbounded growth on warm instances
    if (map.size > 2000) {
      for (const [k, v] of map.entries()) {
        if (now - v.windowStart > windowMs) map.delete(k);
      }
    }
    return true;
  }
  if (entry.count >= maxRequests) return false;
  entry.count += 1;
  return true;
}

function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || '';
  return String(fwd).split(',')[0].trim() || 'unknown';
}

function isHostMatch(urlStr, reqHost) {
  if (!urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    if (reqHost && parsed.host.toLowerCase() === reqHost.toLowerCase()) return true;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true;
  } catch {
    return false;
  }
  return false;
}

function isAllowedOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return null;

  const extraAllowed = (process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraAllowed.includes(origin)) return origin;

  const reqHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '');
  return isHostMatch(origin, reqHost) ? origin : null;
}

function hasValidSameOriginContext(req) {
  const reqHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '');
  const origin = req.headers?.origin;
  const referer = req.headers?.referer;
  if (origin) return Boolean(isAllowedOrigin(req));
  if (referer) return isHostMatch(referer, reqHost);
  return true;
}

function setSecurityCorsHeaders(req, res) {
  const allowedOrigin = isAllowedOrigin(req);
  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
}

/**
 * Normalizes phone number to international / local provider digits
 */
function normalizePhone(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  let digits = trimmed.replace(/\D/g, '');

  if (trimmed.startsWith('+')) {
    return digits;
  }
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = '233' + digits.slice(1);
  } else if (!digits.startsWith('233') && digits.length <= 10) {
    digits = '233' + digits;
  }
  return digits;
}

function isSafePublicEndpointUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('provider:')) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeAttendeeName(raw) {
  const clean = String(raw || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/www\.\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, 60);
  return clean || 'there';
}

async function verifyCaller(authHeader) {
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return null;
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt || jwt === SUPABASE_ANON_KEY) return null;

  try {
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${jwt}`,
      },
    });
    if (!userRes.ok) return null;
    const user = await userRes.json();
    if (!user?.id) return null;

    const profileUrl = `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=role,is_active`;
    let profs = null;

    if (SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const srRes = await fetch(profileUrl, {
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          },
        });
        if (srRes.ok) profs = await srRes.json();
      } catch {}
    }

    if (!Array.isArray(profs) || profs.length === 0) {
      const jwtRes = await fetch(profileUrl, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${jwt}`,
        },
      });
      if (jwtRes.ok) profs = await jwtRes.json();
    }

    const profile = Array.isArray(profs) ? profs[0] : null;
    if (profile?.is_active === true && (profile.role === 'admin' || profile.role === 'usher')) {
      return { user, role: profile.role, jwt };
    }
  } catch {
    return null;
  }
  return null;
}

function formatGatewayItem(item) {
  let provider = (item.provider || 'mnotify').toLowerCase().trim();
  let endpoint = (item.endpoint_url || '').trim();
  if (endpoint.startsWith('provider:')) {
    provider = endpoint.slice(9).toLowerCase().trim();
    endpoint = '';
  }
  if ((provider === 'custom' || !provider) && (!endpoint || !endpoint.startsWith('http'))) {
    provider = 'mnotify';
  }
  return {
    provider,
    sender_id: item.sender_id || 'CONFERENCE',
    api_key: (item.api_key || item.api_key_encrypted || '').trim(),
    api_secret: (item.api_secret || item.api_secret_encrypted || '').trim(),
    endpoint_url: endpoint.startsWith('http') ? endpoint : null,
  };
}

/**
 * Resolves the active SMS gateway strictly from privileged server sources:
 * 1. Service role query on sms_gateway_settings
 * 2. Verified Admin JWT query on sms_gateway_settings (for admin requests)
 * 3. Server environment variables (SMS_API_KEY, etc.)
 */
async function fetchActiveGateway(caller) {
  if (SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/sms_gateway_settings?is_active=eq.true&limit=1`, {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
      });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0 && (list[0].api_key_encrypted || list[0].api_key)) {
          return formatGatewayItem(list[0]);
        }
      }
    } catch (e) {
      console.warn('Service role gateway lookup note:', e);
    }
  }

  if (caller?.role === 'admin' && caller.jwt) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/sms_gateway_settings?is_active=eq.true&limit=1`, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${caller.jwt}`,
        },
      });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0 && (list[0].api_key_encrypted || list[0].api_key)) {
          return formatGatewayItem(list[0]);
        }
      }
    } catch (e) {
      console.warn('Admin JWT gateway lookup note:', e);
    }
  }

  if (process.env.SMS_API_KEY) {
    return {
      provider: (process.env.SMS_PROVIDER || 'mnotify').toLowerCase().trim(),
      sender_id: process.env.SMS_SENDER_ID || 'CONFERENCE',
      api_key: process.env.SMS_API_KEY.trim(),
      api_secret: (process.env.SMS_API_SECRET || '').trim(),
      endpoint_url: isSafePublicEndpointUrl(process.env.SMS_ENDPOINT_URL) ? process.env.SMS_ENDPOINT_URL : null,
    };
  }

  return null;
}

async function fetchConferenceMeta() {
  const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  const auth = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/conference_settings?select=conference_name,venue&limit=1`, {
      headers: { apikey: key, Authorization: `Bearer ${auth}` },
    });
    if (res.ok) {
      const list = await res.json();
      return list?.[0] || null;
    }
  } catch {}
  return null;
}

/**
 * Verifies a recent registration exists for unauthenticated public confirmation requests
 * and enforces a 15-minute deduplication cooldown in sms_logs.
 */
async function verifyRecentPublicRegistration(last9) {
  if (!SUPABASE_SERVICE_ROLE_KEY) {
    return { checked: false, allowed: true, fullName: null, deduplicated: false };
  }

  const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  try {
    const regUrl =
      `${SUPABASE_URL}/rest/v1/registrants?contact_phone=ilike.*${encodeURIComponent(last9)}` +
      `&created_at=gte.${encodeURIComponent(fifteenMinAgo)}` +
      `&select=id,full_name,created_at&order=created_at.desc&limit=1`;

    const regRes = await fetch(regUrl, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (!regRes.ok) {
      return { checked: false, allowed: false, error: 'Could not verify registration record.' };
    }
    const regs = await regRes.json();
    if (!Array.isArray(regs) || regs.length === 0) {
      return { checked: true, allowed: false, error: 'Confirmation SMS is only permitted immediately after registration.' };
    }

    const logUrl =
      `${SUPABASE_URL}/rest/v1/sms_logs?recipient_phone=ilike.*${encodeURIComponent(last9)}` +
      `&campaign_type=eq.auto_confirmation&status=eq.sent` +
      `&sent_at=gte.${encodeURIComponent(fifteenMinAgo)}` +
      `&select=id&limit=1`;

    const logRes = await fetch(logUrl, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (logRes.ok) {
      const logs = await logRes.json();
      if (Array.isArray(logs) && logs.length > 0) {
        return { checked: true, allowed: true, deduplicated: true, fullName: regs[0].full_name };
      }
    }

    return { checked: true, allowed: true, deduplicated: false, fullName: regs[0].full_name };
  } catch {
    return { checked: false, allowed: false, error: 'Registration verification failed.' };
  }
}

async function logSmsAttempt({ phone, message, provider, status, errorMessage, campaignType, caller }) {
  const key = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
  const auth = SUPABASE_SERVICE_ROLE_KEY || caller?.jwt || SUPABASE_ANON_KEY;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/sms_logs`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${auth}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({
        recipient_phone: phone,
        message,
        campaign_type: campaignType,
        status,
        provider,
        error_message: errorMessage,
        sent_by: caller?.user?.id || null,
        sent_at: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.warn('Could not write sms_log in serverless function:', err);
  }
}

async function dispatchToProvider({ phone, message, gateway }) {
  let provider = (gateway.provider || 'mnotify').toLowerCase().trim();
  let endpoint = (gateway.endpoint_url || '').trim();
  if (endpoint.startsWith('provider:')) {
    provider = endpoint.slice(9).toLowerCase().trim();
    endpoint = '';
  }
  if ((provider === 'custom' || !provider) && (!endpoint || !endpoint.startsWith('http'))) {
    provider = 'mnotify';
  }

  const apiKey = (gateway.api_key || '').trim();
  const apiSecret = (gateway.api_secret || '').trim();
  const senderId = (gateway.sender_id || 'CONFERENCE').trim();
  const normalizedPhone = normalizePhone(phone);

  if (provider === 'arkesel') {
    const res = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sender: senderId,
        message,
        recipients: [normalizedPhone],
      }),
    });

    const json = await res.json().catch(() => null);
    if (res.ok && json && json.status !== 'error') {
      return { ok: true, data: json };
    }

    try {
      const v1Url = `https://sms.arkesel.com/sms/api?action=send-sms&api_key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(normalizedPhone)}&from=${encodeURIComponent(senderId)}&sms=${encodeURIComponent(message)}`;
      const v1Res = await fetch(v1Url);
      const v1Json = await v1Res.json().catch(() => null);
      if (v1Res.ok && v1Json && (v1Json.code === 'ok' || v1Json.code === '100' || v1Json.code === 100)) {
        return { ok: true, data: v1Json };
      }
      const errMsg = v1Json?.message || json?.message || `Arkesel dispatch failed with HTTP ${res.status}`;
      return { ok: false, error: errMsg };
    } catch {
      const errMsg = json?.message || `Arkesel dispatch failed with HTTP ${res.status}`;
      return { ok: false, error: errMsg };
    }
  }

  if (provider === 'mnotify') {
    const mnotifyPhone = (normalizedPhone.startsWith('233') && normalizedPhone.length === 12)
      ? '0' + normalizedPhone.slice(3)
      : normalizedPhone;

    try {
      const v2Url = `https://api.mnotify.com/api/sms/quick?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(v2Url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: [mnotifyPhone],
          sender: senderId,
          message,
          is_schedule: false,
        }),
      });

      const json = await res.json().catch(() => null);
      if (res.ok && json && (json.status === 'success' || json.code === '1000' || json.code === 1000)) {
        return { ok: true, data: json };
      }
    } catch (v2Err) {
      console.warn('mNotify v2 quick endpoint error, trying v1:', v2Err);
    }

    try {
      const v1Url = `https://apps.mnotify.net/smsapi?key=${encodeURIComponent(apiKey)}&to=${encodeURIComponent(mnotifyPhone)}&msg=${encodeURIComponent(message)}&sender_id=${encodeURIComponent(senderId)}`;
      const v1Res = await fetch(v1Url);
      const v1Json = await v1Res.json().catch(() => null);
      if (v1Res.ok && v1Json && (!v1Json.status || v1Json.status === 'success' || v1Json.code === '1000' || v1Json.code === 1000)) {
        return { ok: true, data: v1Json };
      }
      const errMsg = v1Json?.message || v1Json?.error || `mNotify send failed (${v1Res.status})`;
      return { ok: false, error: errMsg };
    } catch {
      return { ok: false, error: 'mNotify dispatch failed across both v2 and v1 endpoints.' };
    }
  }

  if (provider === 'hubtel') {
    const authHeader = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
    const params = new URLSearchParams({
      From: senderId,
      To: normalizedPhone,
      Content: message,
      ClientId: apiKey,
      ClientSecret: apiSecret,
    });
    const res = await fetch(`https://smsc.hubtel.com/v1/messages/send?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Basic ${authHeader}` },
    });

    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch {}

    if (!res.ok) {
      const errMsg = json?.message || `Hubtel send failed with HTTP ${res.status}`;
      return { ok: false, error: errMsg };
    }
    return { ok: true, data: json || { ok: true } };
  }

  if (provider === 'africastalking') {
    const res = await fetch('https://api.africastalking.com/version1/messaging', {
      method: 'POST',
      headers: {
        apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        username: apiSecret || 'sandbox',
        to: `+${normalizedPhone}`,
        message,
        from: senderId,
      }),
    });

    const json = await res.json().catch(() => null);
    const recipient = json?.SMSMessageData?.Recipients?.[0];
    if (!res.ok || (recipient && recipient.status !== 'Success')) {
      const errMsg = recipient?.status || json?.SMSMessageData?.Message || `Africa's Talking send failed (${res.status})`;
      return { ok: false, error: errMsg };
    }
    return { ok: true, data: json };
  }

  if (provider === 'twilio') {
    const accountSid = apiSecret;
    const authHeader = Buffer.from(`${accountSid}:${apiKey}`).toString('base64');
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        To: `+${normalizedPhone}`,
        From: senderId,
        Body: message,
      }),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const errMsg = json?.message || `Twilio send failed (${res.status})`;
      return { ok: false, error: errMsg };
    }
    return { ok: true, data: json };
  }

  if (provider === 'vonage') {
    const res = await fetch('https://rest.nexmo.com/sms/json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        api_secret: apiSecret,
        to: normalizedPhone,
        from: senderId,
        text: message,
      }),
    });

    const json = await res.json().catch(() => null);
    const msgStatus = json?.messages?.[0]?.status;
    if (!res.ok || msgStatus !== '0') {
      const errMsg = json?.messages?.[0]?.['error-text'] || `Vonage send failed (${res.status})`;
      return { ok: false, error: errMsg };
    }
    return { ok: true, data: json };
  }

  // Custom Gateway / Universal HTTP API (only allow validated public URLs)
  const customEndpoint = endpoint || 'https://api.smsghana.com/v1/sms/send';
  if (!isSafePublicEndpointUrl(customEndpoint)) {
    return { ok: false, error: 'Custom gateway endpoint URL is invalid or disallowed.' };
  }

  let finalUrl = customEndpoint
    .replace(/\{API_KEY\}/g, encodeURIComponent(apiKey))
    .replace(/\{SENDER_ID\}/g, encodeURIComponent(senderId))
    .replace(/\{TO\}/g, encodeURIComponent(normalizedPhone))
    .replace(/\{MESSAGE\}/g, encodeURIComponent(message));

  if (!finalUrl.includes(encodeURIComponent(normalizedPhone))) {
    const sep = finalUrl.includes('?') ? '&' : '?';
    finalUrl += `${sep}key=${encodeURIComponent(apiKey)}&sender=${encodeURIComponent(senderId)}&to=${encodeURIComponent(normalizedPhone)}&message=${encodeURIComponent(message)}`;
  }

  const res = await fetch(finalUrl, { method: 'GET' });
  if (!res.ok) {
    return { ok: false, error: `Custom Gateway failed with HTTP ${res.status}` };
  }
  return { ok: true, data: { ok: true } };
}

async function processSendSms(req, body) {
  const {
    phone,
    message,
    full_name,
    gateway,
    campaign_type = 'manual_send',
    action = 'send',
  } = body || {};

  const normAction = String(action || 'send').toLowerCase().trim();
  const normCampaign = String(campaign_type || 'manual_send').toLowerCase().trim();

  if (!ALLOWED_CAMPAIGNS.has(normCampaign)) {
    return { status: 400, data: { error: 'Invalid campaign_type.' } };
  }

  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  const caller = await verifyCaller(authHeader);

  const isConfirmation = normCampaign === 'auto_confirmation' || normAction === 'confirmation';

  // Non-confirmation requests (test SMS, broadcasts, invites, custom messages) strictly require an Admin JWT.
  if (!isConfirmation || normAction === 'test') {
    if (!caller) {
      return { status: 401, data: { error: 'Admin authorization required.' } };
    }
    if (caller.role !== 'admin') {
      return { status: 403, data: { error: 'Only administrators can dispatch campaigns or test SMS.' } };
    }
  }

  // Only verified Admins may supply a custom gateway override (e.g. testing unsaved credentials).
  if (gateway && caller?.role !== 'admin') {
    return { status: 403, data: { error: 'Custom gateway override requires admin authorization.' } };
  }
  if (gateway?.endpoint_url && !isSafePublicEndpointUrl(gateway.endpoint_url)) {
    return { status: 400, data: { error: 'Disallowed gateway endpoint URL.' } };
  }

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone || normalizedPhone.length < 7 || normalizedPhone.length > 20) {
    return { status: 400, data: { error: 'A valid phone number is required.' } };
  }
  const last9 = normalizedPhone.slice(-9);

  let finalMsg = '';
  let effectiveCampaign = normAction === 'test' ? 'test_sms' : normCampaign;

  if (isConfirmation && normAction !== 'test') {
    effectiveCampaign = 'auto_confirmation';

    let verifiedName = full_name;

    // Anonymous public confirmation calls from index.html get strict anti-abuse checks.
    if (!caller) {
      const clientIp = getClientIp(req);
      if (!checkRateLimit(ipWindowMap, clientIp, 6, 10 * 60 * 1000)) {
        return { status: 429, data: { error: 'Too many confirmation SMS requests. Please wait a few minutes.' } };
      }
      if (!checkRateLimit(phoneWindowMap, last9, 2, 15 * 60 * 1000)) {
        return { status: 200, data: { ok: true, status: 'sent', deduplicated: true } };
      }

      const regCheck = await verifyRecentPublicRegistration(last9);
      if (!regCheck.allowed) {
        return { status: 403, data: { error: regCheck.error || 'Registration verification required.' } };
      }
      if (regCheck.deduplicated) {
        return { status: 200, data: { ok: true, status: 'sent', deduplicated: true } };
      }
      if (regCheck.fullName) {
        verifiedName = regCheck.fullName;
      }
    }

    // Always construct the auto_confirmation message server-side to prevent arbitrary text/spam injection.
    const meta = await fetchConferenceMeta();
    const confName = (meta?.conference_name || 'the Annual Conference').trim();
    const rawVenue = (meta?.venue || '').trim();
    const cleanVenue = rawVenue ? (rawVenue.length > 40 ? rawVenue.slice(0, 37) + '…' : rawVenue) : '';
    const cleanName = sanitizeAttendeeName(verifiedName);

    finalMsg = `Hi ${cleanName}, your registration for ${confName} is confirmed!`;
    if (cleanVenue) {
      finalMsg += ` Venue: ${cleanVenue}.`;
    }
    finalMsg += ' Present your name or pass at the entrance. See you there!';
  } else {
    // Admin test / campaign / manual send
    const rawMsg = typeof message === 'string' ? message.trim() : '';
    if (rawMsg.length > 1000) {
      return { status: 400, data: { error: 'Message exceeds maximum length of 1000 characters.' } };
    }
    finalMsg = rawMsg;
  }

  let gw = (caller?.role === 'admin' && gateway && gateway.api_key) ? formatGatewayItem(gateway) : null;
  if (!gw || !gw.api_key) {
    gw = await fetchActiveGateway(caller);
  }

  if (!gw || !gw.api_key) {
    return {
      status: 400,
      data: {
        error: 'No active SMS Gateway configured on server. Set SUPABASE_SERVICE_ROLE_KEY (or SMS_API_KEY) in Vercel Environment Variables.',
      },
    };
  }

  if (!finalMsg) {
    finalMsg = normAction === 'test'
      ? `Test SMS from ${gw.sender_id || 'Conference Gateway'}! Your gateway is active and working properly.`
      : 'Conference notification.';
  }

  try {
    const dispatchResult = await dispatchToProvider({
      phone: normalizedPhone,
      message: finalMsg,
      gateway: gw,
    });

    await logSmsAttempt({
      phone: normalizedPhone,
      message: finalMsg,
      provider: gw.provider || 'custom',
      status: dispatchResult.ok ? 'sent' : 'failed',
      errorMessage: dispatchResult.error || null,
      campaignType: effectiveCampaign,
      caller,
    });

    if (!dispatchResult.ok) {
      return {
        status: 422,
        data: {
          error: dispatchResult.error,
          provider: gw.provider,
        },
      };
    }

    return {
      status: 200,
      data: {
        ok: true,
        status: 'sent',
        provider: gw.provider,
      },
    };
  } catch (err) {
    const errorText = err.message || String(err);
    await logSmsAttempt({
      phone: normalizedPhone,
      message: finalMsg,
      provider: gw.provider || 'custom',
      status: 'failed',
      errorMessage: errorText,
      campaignType: effectiveCampaign,
      caller,
    });

    return {
      status: 500,
      data: { error: errorText, provider: gw.provider },
    };
  }
}

module.exports = async function handler(req, res) {
  setSecurityCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    if (req.headers?.origin && !isAllowedOrigin(req)) {
      return res.status(403).end();
    }
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
  }

  if (!hasValidSameOriginContext(req)) {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body || '{}');
    } catch {
      return res.status(400).json({ error: 'Invalid JSON payload in request body.' });
    }
  }

  const result = await processSendSms(req, body);
  return res.status(result.status).json(result.data);
};
