// /api/contact.js — CarvteX contact form handler (Vercel serverless function)
// Sends styled inquiry emails via Resend (https://resend.com). Requires the RESEND_API_KEY
// environment variable to be set in the Vercel project settings.

const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_PER_IP = 3;
const MAX_PER_EMAIL = 2;
const MIN_SUBMIT_MS = 2500; // 2.5 seconds
const MAX_SUBMIT_MS = 24 * 60 * 60 * 1000; // 24 hours

const ipHits = new Map();
const emailHits = new Map();

function computeToken(ts, email) {
  const raw = String(ts) + '|ctx26|' + String(email || '').trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function isAllowedOrigin(req) {
  const origin = String(req.headers.origin || '').toLowerCase();
  const referer = String(req.headers.referer || '').toLowerCase();
  const source = origin || referer;
  if (!source) return false;
  const allowedPatterns = [
    /^https:\/\/(www\.)?carvtex\.hu(\/|$)/,
    /^https:\/\/carvtex[a-z0-9-]*\.vercel\.app(\/|$)/,
    /^http:\/\/localhost(:\d+)?(\/|$)/,
    /^http:\/\/127\.0\.0\.1(:\d+)?(\/|$)/
  ];
  return allowedPatterns.some((re) => re.test(source));
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown');
}

function checkRateLimit(map, key, maxHits, now) {
  if (!key || key === 'unknown') return false;
  if (map.size > 500) {
    for (const [k, list] of map.entries()) {
      const fresh = list.filter((t) => now - t < RATE_WINDOW_MS);
      if (fresh.length === 0) map.delete(k);
      else map.set(k, fresh);
    }
  }
  const prev = (map.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (prev.length >= maxHits) {
    map.set(key, prev);
    return true;
  }
  prev.push(now);
  map.set(key, prev);
  return false;
}

async function verifyTurnstile(token, ip, secretKey) {
  if (!token) return { success: false, codes: ['missing-input-response'] };
  const params = new URLSearchParams();
  params.append('secret', secretKey);
  params.append('response', String(token));
  if (ip && ip !== 'unknown') {
    params.append('remoteip', ip);
  }
  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });
  const data = await resp.json().catch(() => ({}));
  return { success: Boolean(data.success), codes: data['error-codes'] || [] };
}

function detectSpamContent({ name, message, pickupAddress }) {
  const nameStr = String(name || '').trim();
  const msgStr = String(message || '').trim();
  const addrStr = String(pickupAddress || '').trim();
  const combinedLower = (nameStr + ' ' + msgStr + ' ' + addrStr).toLowerCase();

  if (nameStr.length > 120) return 'name_too_long';
  if (msgStr.length > 4000) return 'message_too_long';

  if (/(https?:\/\/|www\.|\.(com|net|org|ru|xyz|top|click|info|biz|io|me|ly)\b)/i.test(nameStr)) {
    return 'url_in_name';
  }
  if (/(<a\s+href|\[url=|\[link=|<script|<iframe|>\s*https?:\/\/|https?:\/\/[^\s]+\s*<<)/i.test(msgStr + ' ' + addrStr)) {
    return 'markup_link';
  }
  const blockedDomains = /(share\.google|forms\.gle|docs\.google\.com\/forms|sites\.google\.com|bit\.ly|tinyurl\.com|tiny\.cc|t\.me\/|wa\.me\/|rb\.gy|cutt\.ly|shorturl\.at|short\.io|rebrand\.ly|goo\.gl|goo\.su|ow\.ly|is\.gd|v\.gd|u\.to|clck\.ru|surl\.li|lnkd\.in|qrco\.de|snip\.ly|bl\.ink|buff\.ly|telegra\.ph|linktr\.ee|t\.co\/|\.[a-z0-9-]+\.(ru|xyz|top|icu|click|loan|gq|tk|ml|cf|pw)\b)/i;
  if (blockedDomains.test(combinedLower)) {
    return 'blocked_domain_or_shortener';
  }
  const urlMatches = (msgStr + ' ' + addrStr).match(/(https?:\/\/[^\s]+|www\.[^\s]+)/gi) || [];
  if (urlMatches.length >= 2) {
    return 'too_many_urls';
  }
  const spamKeywords = [
    /\bseo\s+(service|expert|agency|package|audit|ranking)/i,
    /\bfirst\s+page\s+of\s+google\b/i,
    /\bbuy\s+backlinks\b/i,
    /\bguest\s+post(ing|s)?\b/i,
    /\blink\s+building\b/i,
    /\bdomain\s+authority\b/i,
    /\bincrease\s+(your\s+)?(website\s+)?traffic\b/i,
    /\brank\s+your\s+(site|website)\b/i,
    /\b(crypto|bitcoin|usdt|forex|binary\s+options|trading\s+bot)\b/i,
    /\b(casino|gambling|slot\s+machine|betting|poker)\b/i,
    /\b(viagra|cialis|porn|xxx|escort|adult\s+dating|onlyfans)\b/i,
    /\b(make\s+money\s+online|passive\s+income|free\s+money|loan\s+offer|quick\s+cash)\b/i,
    /\b(whatsapp\s+me|contact\s+me\s+on\s+telegram|dm\s+me\s+on)\b/i,
    /\b(click\s+here\s+to\s+claim|unsubscribe\s+here|opt[\s-]out)\b/i,
    /\b(reveal\s+a\s+special|new\s+benefit\s+with\s+you\s+in\s+mind|uncover\s+more|claim\s+your\s+(reward|prize|bonus|gift)|selected\s+for\s+you|exclusive\s+reward)\b/i
  ];
  for (const re of spamKeywords) {
    if (re.test(combinedLower)) return 'spam_keyword';
  }
  const cyrillicMatches = (nameStr + ' ' + msgStr).match(/[\u0400-\u04FF]/g) || [];
  if (cyrillicMatches.length >= 6) return 'cyrillic_spam';

  if (nameStr.length >= 18 && !/\s/.test(nameStr) && /[A-Z].*[a-z].*[A-Z]/.test(nameStr)) {
    return 'gibberish_name';
  }
  return null;
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

module.exports = async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({
      turnstileSiteKey: (process.env.TURNSTILE_SITE_KEY || '').trim()
    });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const ip = getClientIp(req);

  // Layer 1: Origin / Referer check
  if (!isAllowedOrigin(req)) {
    console.warn('[SPAM BLOCKED] disallowed_origin:', {
      origin: req.headers.origin || null,
      referer: req.headers.referer || null,
      ip
    });
    return res.status(200).json({ ok: true });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  const { name, email, phone, service, message, consent, website, botcheck, pairs, urgency, date, pickup, pickupAddress, _ts, _tk, _hi, cfTurnstileToken } = body;

  // Layer 2: Honeypot check (realistic `website` + legacy `botcheck`)
  if (website || botcheck) {
    console.warn('[SPAM BLOCKED] honeypot_triggered:', { ip, email });
    return res.status(200).json({ ok: true });
  }

  if (!name || !email || !consent) {
    return res.status(400).json({ ok: false, error: 'missing_fields' });
  }
  const cleanEmail = String(email).trim().toLowerCase();
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailPattern.test(cleanEmail)) {
    return res.status(400).json({ ok: false, error: 'invalid_email' });
  }

  // Layer 0 / Cloudflare Turnstile verification (active automatically when TURNSTILE_SECRET_KEY is set)
  const turnstileSecret = (process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (turnstileSecret) {
    try {
      const check = await verifyTurnstile(cfTurnstileToken, ip, turnstileSecret);
      if (!check.success) {
        console.warn('[SPAM BLOCKED] turnstile_failed:', { ip, email: cleanEmail, codes: check.codes });
        return res.status(403).json({ ok: false, error: 'turnstile_failed' });
      }
    } catch (tsErr) {
      console.error('Turnstile verification error:', tsErr);
      return res.status(502).json({ ok: false, error: 'turnstile_error' });
    }
  }

  // Layer 3: Time-trap + JS token + interaction check
  const nowMs = Date.now();
  const loadedAt = Number(_ts);
  const elapsed = nowMs - loadedAt;
  const expectedToken = computeToken(_ts, cleanEmail);
  if (
    !loadedAt ||
    !Number.isFinite(loadedAt) ||
    elapsed < MIN_SUBMIT_MS ||
    elapsed > MAX_SUBMIT_MS ||
    String(_tk || '') !== expectedToken ||
    _hi !== 1
  ) {
    console.warn('[SPAM BLOCKED] timing_or_token_failed:', {
      ip,
      email: cleanEmail,
      elapsed,
      tokenMatch: String(_tk || '') === expectedToken,
      interacted: _hi
    });
    return res.status(200).json({ ok: true });
  }

  // Layer 4: Content & link heuristics
  const spamReason = detectSpamContent({ name, message, pickupAddress });
  if (spamReason) {
    console.warn('[SPAM BLOCKED] content_heuristic:', { reason: spamReason, ip, email: cleanEmail });
    return res.status(200).json({ ok: true });
  }

  // Layer 5: In-memory IP & email rate limiting
  if (checkRateLimit(ipHits, ip, MAX_PER_IP, nowMs) || checkRateLimit(emailHits, cleanEmail, MAX_PER_EMAIL, nowMs)) {
    console.warn('[SPAM BLOCKED] rate_limited:', { ip, email: cleanEmail });
    return res.status(429).json({ ok: false, error: 'rate_limited' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('RESEND_API_KEY is not set in the Vercel project environment variables.');
    return res.status(500).json({ ok: false, error: 'server_not_configured' });
  }

  const toAddress = process.env.CONTACT_TO_EMAIL || 'carvtexszerviz@gmail.com';
  const fromAddress = process.env.CONTACT_FROM_EMAIL || 'CarvteX Síszerviz <no-reply@carvtex.hu>';

  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(email);
  const safePhone = escapeHtml(phone || '-');
  const safeService = escapeHtml(service || 'Nincs megadva (Állapotfelmérés)');
  const safeMessage = escapeHtml(message || '(Nincs megadott megjegyzés)');
  const safePairs = escapeHtml(pairs || '1 pár');
  const rawUrgency = (!urgency || urgency === 'normal') ? 'Normál (24–48 órán belül)' : urgency;
  const safeUrgency = escapeHtml(date ? date : rawUrgency);
  const isPickup = Boolean(pickup);
  const safeAddress = escapeHtml(pickupAddress || '-');

  const now = new Date().toLocaleString('hu-HU', { timeZone: 'Europe/Budapest' });

  // Volume discount note calculation
  let discountBadge = '';
  if (safePairs.includes('5+')) {
    discountBadge = '<span style="display:inline-block;background:#fef3c7;color:#b45309;padding:2px 8px;border-radius:4px;font-size:12px;font-weight:700;margin-left:8px;">🎿 CSOPORTOS KEDVEZMÉNY (-20%)</span>';
  } else if (safePairs.includes('3') || safePairs.includes('+')) {
    discountBadge = '<span style="display:inline-block;background:#fef3c7;color:#b45309;padding:2px 8px;border-radius:4px;font-size:12px;font-weight:700;margin-left:8px;">🎿 CSALÁDI CSOMAG (-15%)</span>';
  } else if (safePairs.includes('2')) {
    discountBadge = '<span style="display:inline-block;background:#e0f2fe;color:#0369a1;padding:2px 8px;border-radius:4px;font-size:12px;font-weight:700;margin-left:8px;">🎿 PÁROS KEDVEZMÉNY (-10%)</span>';
  }

  const pickupBadge = isPickup
    ? '<span style="display:inline-block;background:#dcfce7;color:#15803d;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;">🚚 HÁZTÓL-HÁZIG FELVÉTEL KÉRVE</span>'
    : '<span style="display:inline-block;background:#f1f5f9;color:#64748b;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;">🏠 Ügyfél hozza a műhelybe</span>';

  const urgencyBadge = safeUrgency.includes('Hétvégén') || safeUrgency.includes('Sürgős')
    ? '<span style="display:inline-block;background:#fee2e2;color:#b91c1c;padding:2px 8px;border-radius:4px;font-size:12px;font-weight:700;margin-left:8px;">⚡ SÜRGŐS</span>'
    : '';

  const cleanPhoneDigits = String(phone || '').replace(/[^0-9+]/g, '');

  try {
    // 1. Email notification to CarvteX (Bence)
    const adminNotificationHtml = `
      <!DOCTYPE html>
      <html lang="hu">
      <head>
        <meta charset="utf-8">
        <title>Új időpontfoglalás — CarvteX</title>
      </head>
      <body style="margin:0;padding:20px;background-color:#f4f6f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 12px rgba(0,0,0,0.06);border:1px solid #e2e8f0;">
          <!-- Header -->
          <tr>
            <td style="background:#0B1C2C;padding:28px 32px;text-align:left;border-bottom:3px solid #1E9BE0;">
              <table width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <span style="font-size:26px;font-weight:900;letter-spacing:1px;color:#ffffff;text-transform:uppercase;">CARV<span style="color:#1E9BE0;">TEX</span></span>
                    <div style="font-size:12px;color:#94a3b8;letter-spacing:1.5px;text-transform:uppercase;margin-top:2px;">Síszerviz Délegyháza</div>
                  </td>
                  <td style="text-align:right;">
                    <span style="background:#1E9BE0;color:#ffffff;font-size:11px;font-weight:700;padding:6px 12px;border-radius:20px;letter-spacing:0.5px;text-transform:uppercase;">Új foglalás</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <!-- Content -->
          <tr>
            <td style="padding:32px;">
              <h2 style="margin:0 0 8px 0;font-size:20px;color:#0B1C2C;font-weight:800;">Új megkeresés érkezett a weboldalról</h2>
              <p style="margin:0 0 24px 0;font-size:13px;color:#64748b;">Érkezett: <strong>${now}</strong></p>

              <!-- Delivery status badge -->
              <div style="margin-bottom:24px;">
                ${pickupBadge}
              </div>

              <!-- Quick action bar -->
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin-bottom:24px;text-align:center;">
                <div style="font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:10px;">Gyors műveletek az ügyféllel:</div>
                <div style="display:inline-block;">
                  ${cleanPhoneDigits ? `<a href="tel:${cleanPhoneDigits}" style="display:inline-block;background:#0B1C2C;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-size:13px;font-weight:700;margin:4px;">📞 Hívás (${safePhone})</a>` : ''}
                  ${cleanPhoneDigits ? `<a href="https://wa.me/${cleanPhoneDigits.replace('+', '')}" style="display:inline-block;background:#25D366;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-size:13px;font-weight:700;margin:4px;">💬 WhatsApp</a>` : ''}
                  <a href="mailto:${safeEmail}?subject=Re: CarvteX Síszerviz időpont egyeztetés" style="display:inline-block;background:#1E9BE0;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-size:13px;font-weight:700;margin:4px;">✉️ Válasz email</a>
                </div>
              </div>

              <!-- Details Table -->
              <table width="100%" border="0" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:24px;">
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;width:35%;">Ügyfél neve:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;font-weight:700;">${safeName}</td>
                </tr>
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;">Email cím:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;"><a href="mailto:${safeEmail}" style="color:#1E9BE0;text-decoration:none;font-weight:600;">${safeEmail}</a></td>
                </tr>
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;">Telefonszám:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;font-weight:600;">${safePhone}</td>
                </tr>
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;">Választott csomag:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;font-weight:700;">${safeService}</td>
                </tr>
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;">Sílécek darabszáma:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;font-weight:700;">${safePairs} ${discountBadge}</td>
                </tr>
                <tr style="border-bottom:1px solid #edf2f7;">
                  <td style="padding:10px 0;font-size:13px;color:#64748b;">Időzítés / határidő:</td>
                  <td style="padding:10px 0;font-size:14px;color:#0B1C2C;font-weight:600;">${safeUrgency} ${urgencyBadge}</td>
                </tr>
                ${isPickup ? `
                <tr style="border-bottom:1px solid #edf2f7;background:#f0fdf4;">
                  <td style="padding:12px 8px;font-size:13px;color:#166534;font-weight:700;">Átvételi & visszaszállítási cím:</td>
                  <td style="padding:12px 8px;font-size:14px;color:#14532d;font-weight:700;">
                    ${safeAddress}<br>
                    <a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(safeAddress)}" target="_blank" style="font-size:12px;color:#1E9BE0;text-decoration:underline;">📍 Cím megnyitása Google Maps-en</a>
                  </td>
                </tr>` : ''}
              </table>

              <!-- Customer Message Box -->
              <div style="background:#f8fafc;border-left:4px solid #1E9BE0;padding:14px 16px;border-radius:0 8px 8px 0;margin-bottom:24px;">
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;color:#64748b;margin-bottom:6px;letter-spacing:0.5px;">Üzenet / Megjegyzés:</div>
                <div style="font-size:14px;color:#334155;line-height:1.5;">${safeMessage.replace(/\n/g, '<br>')}</div>
              </div>

              <div style="background:#f1f5f9;border-radius:8px;padding:16px;text-align:center;">
                <span style="font-size:12px;color:#64748b;">Ez egy automatikus értesítő a <a href="https://www.carvtex.hu" style="color:#1E9BE0;text-decoration:none;font-weight:600;">carvtex.hu</a> weboldalról.</span>
              </div>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;

    const adminResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [toAddress],
        reply_to: String(email).trim(),
        subject: `[CarvteX Foglalás] ${safeName} — ${safeService} (${safePairs})`,
        html: adminNotificationHtml,
      }),
    });

    if (!adminResponse.ok) {
      const errText = await adminResponse.text();
      console.error('Resend API error (admin notification):', adminResponse.status, errText);
      return res.status(502).json({ ok: false, error: 'email_provider_error', details: errText });
    }

    // 2. Customer auto-reply confirmation email
    const customerConfirmationHtml = `
      <!DOCTYPE html>
      <html lang="hu">
      <head>
        <meta charset="utf-8">
        <title>Időpontfoglalás megerősítése — CarvteX Síszerviz</title>
      </head>
      <body style="margin:0;padding:20px;background-color:#f4f6f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 12px rgba(0,0,0,0.06);border:1px solid #e2e8f0;">
          <!-- Header -->
          <tr>
            <td style="background:#0B1C2C;padding:32px;text-align:center;border-bottom:3px solid #1E9BE0;">
              <span style="font-size:28px;font-weight:900;letter-spacing:1.5px;color:#ffffff;text-transform:uppercase;">CARV<span style="color:#1E9BE0;">TEX</span></span>
              <div style="font-size:12px;color:#94a3b8;letter-spacing:2px;text-transform:uppercase;margin-top:4px;">Síszerviz • Délegyháza</div>
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:36px 32px;">
              <h2 style="margin:0 0 12px 0;font-size:22px;color:#0B1C2C;font-weight:800;">Kedves ${safeName}!</h2>
              <p style="margin:0 0 20px 0;font-size:15px;line-height:1.6;color:#334155;">
                Köszönjük megkeresésedet! Az időpontfoglalási igényed sikeresen megérkezett műhelyünkbe. Hamarosan jelentkezünk a megadott elérhetőségeiden a pontos időpont és részletek véglegesítéséhez.
              </p>

              <!-- Summary Card -->
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:20px;margin-bottom:28px;">
                <div style="font-size:12px;font-weight:800;color:#1E9BE0;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px;">A leadott foglalásod adatai:</div>
                <table width="100%" border="0" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px;">
                  <tr>
                    <td style="padding:6px 0;color:#64748b;width:40%;">Szolgáltatás:</td>
                    <td style="padding:6px 0;color:#0B1C2C;font-weight:700;">${safeService}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;color:#64748b;">Sílécek száma:</td>
                    <td style="padding:6px 0;color:#0B1C2C;font-weight:700;">${safePairs} ${discountBadge}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;color:#64748b;">Kért határidő:</td>
                    <td style="padding:6px 0;color:#0B1C2C;font-weight:600;">${safeUrgency} ${urgencyBadge}</td>
                  </tr>
                  <tr>
                    <td style="padding:6px 0;color:#64748b;">Szállítás módja:</td>
                    <td style="padding:6px 0;color:#0B1C2C;font-weight:600;">${isPickup ? '🚚 Háztól-házig szállítás (20 km-es körzetben)' : '🏠 Személyes leadás a délegyházi műhelyben'}</td>
                  </tr>
                  ${isPickup ? `
                  <tr>
                    <td style="padding:6px 0;color:#64748b;">Megadott cím:</td>
                    <td style="padding:6px 0;color:#0B1C2C;font-weight:600;">${safeAddress}</td>
                  </tr>` : ''}
                </table>
              </div>

              <!-- Helpful Tips -->
              <div style="background:#f0f9ff;border-left:4px solid #1E9BE0;padding:16px 18px;border-radius:0 8px 8px 0;margin-bottom:28px;">
                <div style="font-weight:700;color:#0369a1;font-size:14px;margin-bottom:6px;">💡 Hasznos tudnivaló a leadáshoz:</div>
                <ul style="margin:0;padding-left:18px;font-size:13px;color:#0c4a6e;line-height:1.6;">
                  <li>Kötésbeállításhoz kérjük, hozz magaddal <strong>egy darab síbakancsot</strong> a pontos beállításhoz.</li>
                  <li>Műhelyünk előtt közvetlen, ingyenes parkolási lehetőség áll rendelkezésedre a ki- és bepakoláshoz.</li>
                  <li>Ha kérdésed merülne fel vagy módosítanál, közvetlenül elérsz minket telefonon vagy WhatsAppon is.</li>
                </ul>
              </div>

              <!-- Workshop info card -->
              <div style="background:#0B1C2C;color:#ffffff;border-radius:10px;padding:24px;text-align:center;">
                <div style="font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#94a3b8;margin-bottom:4px;">CarvteX Síszerviz Műhely</div>
                <div style="font-size:16px;font-weight:800;color:#ffffff;margin-bottom:4px;">Szappanos Bence</div>
                <div style="font-size:13px;color:#cbd5e1;margin-bottom:14px;">Délegyháza, Magyarország (Budapest déli agglomeráció)</div>
                <div style="margin-bottom:16px;">
                  <a href="tel:+36308849273" style="display:inline-block;background:#1E9BE0;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:700;font-size:13px;margin:4px;">📞 +36 30 884 9273</a>
                  <a href="https://wa.me/36308849273" style="display:inline-block;background:#25D366;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:700;font-size:13px;margin:4px;">💬 WhatsApp</a>
                </div>
                <div style="font-size:11px;color:#94a3b8;">
                  A pontos házszámot az időpont megerősítésekor küldjük el.
                </div>
              </div>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="background:#f1f5f9;padding:20px;text-align:center;border-top:1px solid #e2e8f0;">
              <span style="font-size:12px;color:#64748b;">
                © 2026 CarvteX Síszerviz • <a href="https://www.carvtex.hu" style="color:#1E9BE0;text-decoration:none;">www.carvtex.hu</a>
              </span>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;

    // Send customer confirmation (awaited so Vercel doesn't kill the function early,
    // but errors are caught so a client mail rejection won't fail the inquiry).
    try {
      const customerResponse = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [String(email).trim()],
          reply_to: toAddress,
          subject: 'Időpontfoglalási igényed megérkezett — CarvteX Síszerviz',
          html: customerConfirmationHtml,
        }),
      });
      if (!customerResponse.ok) {
        const custErr = await customerResponse.text();
        console.warn('Customer confirmation email failed:', customerResponse.status, custErr);
      }
    } catch (err) {
      console.warn('Customer confirmation email failed silently:', err);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Unhandled serverless error:', err);
    return res.status(500).json({ ok: false, error: 'internal_error' });
  }
};
