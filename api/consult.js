/* 공통 상담 서버 — _starter 공통판. 현장 폴더에서 직접 고치지 않는다.
   현장마다 다른 값은 전부 ../site.config.json 에서 읽는다 (현장명·링크·색이 남의 것으로 나가는 사고 차단).
   비밀값은 Vercel 환경변수만: SUPABASE_URL, SUPABASE_ANON_KEY, RESEND_API_KEY, (선택) NOTIFY_TO */
const SITE = require('../site.config.json');

// 상담 알림 기본 수신 주소 (2026-11-15 대표님 결정: 네이버로 통일)
const NOTIFY_TO = (process.env.NOTIFY_TO || 'xinkorea@naver.com').split(',').map((s) => s.trim()).filter(Boolean);
const TRACK_KEYS = ['n_keyword', 'n_query', 'n_campaign', 'n_ad_group', 'n_ad', 'n_media', 'n_rank', 'n_keyword_id',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const optStr = (v, max) => v == null || v === '' || (typeof v === 'string' && v.length <= max);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', SITE.domain || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const b = req.body || {};
  const { name, phone, unit_type, message, birth, visit_date, channel, privacy_consent, marketing_consent, attribution } = b;

  /* ── 입력 검사 (신뢰 경계) ── */
  if (typeof name !== 'string' || !name.trim() || name.length > 80 ||
      typeof phone !== 'string' || !/^[0-9\s()+-]{9,20}$/.test(phone) || !/^0\d{8,10}$/.test(phone.replace(/\D/g, '')) ||
      !optStr(unit_type, 80) || !optStr(message, 2000) || !optStr(visit_date, 40) ||
      (birth != null && birth !== '' && (typeof birth !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(birth)))) {
    return res.status(400).json({ error: '이름과 연락처 등 입력 내용을 확인해 주세요.' });
  }
  if (SITE.collectBirth && !birth) return res.status(400).json({ error: '생년월일을 입력해 주세요.' });
  if (privacy_consent !== true || (marketing_consent !== undefined && typeof marketing_consent !== 'boolean')) {
    return res.status(400).json({ error: '개인정보 수집·이용 동의를 확인해 주세요.' });
  }

  /* ── 광고 유입 구분: 허용 값만 source 에 붙인다 ── */
  const via = channel === 'toss' ? '토스' : channel === 'naver' ? '네이버' : '';
  const SOURCE = via ? `${via}-${SITE.sourceLabel}` : SITE.sourceLabel;
  const tracking = {};
  for (const k of TRACK_KEYS) if (attribution && typeof attribution[k] === 'string') tracking[k] = attribution[k].slice(0, 200);

  // 생년월일·방문일은 전용 칼럼이 없어 message 앞에 붙인다. 관리 화면이 이 형식을 읽으므로 바꾸지 않는다.
  const storedMessage = [
    birth ? `[생년월일] ${birth}` : '',
    visit_date ? `[방문 희망일] ${visit_date}` : '',
    message || '',
    '[접수 정보] ' + JSON.stringify({ privacy_consent: true, marketing_consent: marketing_consent === true,
      consent_version: SITE.consentVersion, received_at: new Date().toISOString(), attribution: tracking })
  ].filter(Boolean).join('\n');

  /* ── 1. Supabase 저장 ── */
  const SB_URL = process.env.SUPABASE_URL, SB_KEY = process.env.SUPABASE_ANON_KEY;
  if (!SB_URL || !SB_KEY) {
    console.error('consult: SUPABASE_URL / SUPABASE_ANON_KEY 환경변수가 없습니다');
    return res.status(500).json({ error: '접수 저장에 실패했습니다. 대표번호로 연락해 주세요.' });
  }
  let sb;
  try {
    sb = await fetch(`${SB_URL}/rest/v1/consultations`, {
      method: 'POST',
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ name: name.trim(), phone, unit_type: unit_type || null, message: storedMessage, source: SOURCE })
    });
  } catch (_) {
    console.error('consult storage transport failure');
    return res.status(500).json({ error: '접수 저장을 확인하지 못했습니다. 대표번호로 연락해 주세요.' });
  }
  if (!sb.ok) {
    console.error('consult storage failure:', sb.status);
    return res.status(500).json({ error: '접수 저장에 실패했습니다. 잠시 후 다시 시도해 주세요.' });
  }

  /* ── 2. Resend 알림 — 실패해도 저장은 끝났으므로 200, 대신 로그와 mail 값으로 남긴다 ── */
  if (!process.env.RESEND_API_KEY) {
    console.error('Resend: RESEND_API_KEY 환경변수가 없습니다 (저장은 완료)');
    return res.status(200).json({ success: true, mail: 'no-key' });
  }
  const color = /^#[0-9a-f]{6}$/i.test(SITE.brandColor || '') ? SITE.brandColor : '#333333';
  const row = (k, v) => `<tr><td style="padding:10px 14px;background:#f5f5f5;font-weight:700;width:30%;border:1px solid #ddd;">${k}</td>` +
    `<td style="padding:10px 14px;border:1px solid #ddd;white-space:pre-wrap;">${v}</td></tr>`;
  try {
    const mail = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'onboarding@resend.dev',
        to: NOTIFY_TO,
        subject: `[${SITE.siteName}${via ? ' · ' + via + ' 광고' : ''}] 새 상담 접수 — ${name.trim()}`,
        html: `<div style="font-family:'Apple SD Gothic Neo',sans-serif;max-width:520px;margin:0 auto;">
          <h2 style="color:${color};border-bottom:2px solid ${color};padding-bottom:10px;">${esc(SITE.siteName)} · 새 상담 접수</h2>
          <table style="width:100%;border-collapse:collapse;">
            ${row('현장', `<strong style="color:${color};">${esc(SITE.siteName)}</strong>`)}
            ${row('유입', esc(SOURCE))}
            ${row('이름', esc(name.trim()))}
            ${row('연락처', `<a href="tel:${esc(phone)}">${esc(phone)}</a>`)}
            ${row('관심 타입', esc(unit_type) || '미선택')}
            ${row('내용', esc(storedMessage))}
          </table>
          <p style="margin-top:20px;color:#777;font-size:12px;">${esc(SITE.siteName)} ·
            <a href="${esc(SITE.domain)}" style="color:${color};">홈페이지 바로가기</a></p></div>`
      })
    });
    if (!mail.ok) {
      console.error('Resend 발송 실패:', mail.status);
      return res.status(200).json({ success: true, mail: 'failed' });
    }
    return res.status(200).json({ success: true, mail: 'sent' });
  } catch (_) {
    console.error('Resend 호출 예외 (저장은 완료)');
    return res.status(200).json({ success: true, mail: 'failed' });
  }
};
