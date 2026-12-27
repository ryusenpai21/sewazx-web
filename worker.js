// Situs + API Sewa ZX
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const clean = v => String(v ?? '').replace(/[<>"'`\\]/g, '').slice(0, 400);
const proofOk = p => typeof p === 'string' && p.length < 1500000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(p);
const FIELDS = ['txDate','name','wa','identityNote','unitId','unitName','startDate','endDate','handover','city','address','mapLink','method'];
const NUMS = ['dailyRate','days','distanceKm','estDeliveryFee','total'];
const HOUR = 36e5, DP = 50000, MAXDAY = 30;
const waNum = v => String(v).replace(/\D/g, '').replace(/^0/, '62');
const TTL = 90 * 86400;
const CAP = { proof: 'hasProof', ktp: 'hasKtp', serah: 'hasSerah' };
const expiry = b => b.status === 'Menunggu' && !b.paymentProof && !b.hasProof && b.createdAt ? b.createdAt + HOUR : 0;
const live = m => m && !m.x && !(m.h && m.h < Date.now());
const meta = b => ({ u: b.unitId, s: b.startDate, e: b.endDate, x: b.status === 'Dibatalkan', h: expiry(b), w: waNum(b.wa), p: b.status === 'Menunggu', n: b.payNow || 0 });
const putFile = (env, code, kind, data) => env.SEWAZX_KV.put(`f:${code}:${kind}`, data, { expirationTtl: TTL });
const save = async (env, b) => {
  // foto disimpan terpisah dan terhapus otomatis setelah 90 hari
  if (proofOk(b.paymentProof)) { await putFile(env, b.code, 'proof', b.paymentProof); b.hasProof = true; }
  b.paymentProof = '';
  await env.SEWAZX_KV.put('b:' + b.code, JSON.stringify(b), { metadata: meta(b) });
};
const read = async (env, code) => {
  const b = await env.SEWAZX_KV.get('b:' + code, 'json');
  if (b && expiry(b) && expiry(b) < Date.now()) b.status = 'Dibatalkan';
  return b;
};
async function keys(env) {
  let out = [], cursor;
  do { const r = await env.SEWAZX_KV.list({ prefix: 'b:', cursor }); out = out.concat(r.keys); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
const end = (s, e) => e > s ? e : new Date(Date.parse(s) + 864e5).toISOString().slice(0, 10);

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    const auth = req.headers.get('Authorization');
    const isAdmin = !!env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
    if (auth && !isAdmin) return json({ error: 'Kata sandi salah' }, 401);
    const M = req.method;
    let body = {};
    if (M === 'POST' || M === 'PUT') {
      try { body = await req.json(); } catch { return json({ error: 'Data tidak valid' }, 400); }
    }

    if (path === '/api/config') return json({ siteKey: env.TURNSTILE_SECRET ? env.TURNSTILE_SITEKEY || '' : '' });

    if (path === '/api/booking' && M === 'POST') {
      if (env.TURNSTILE_SECRET) {
        const form = new FormData();
        form.append('secret', env.TURNSTILE_SECRET);
        form.append('response', String(body.turnstile || ''));
        const v = await (await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form })).json();
        if (!v.success) return json({ error: 'Verifikasi anti-bot gagal, coba lagi' }, 403);
      }
      const b = { status: 'Menunggu', paymentProof: '', createdAt: Date.now() };
      FIELDS.forEach(f => b[f] = clean(body[f]));
      NUMS.forEach(f => b[f] = Number(body[f]) || 0);
      if (!/^https:\/\//.test(b.mapLink)) b.mapLink = '';
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if (!b.name || !b.wa || !b.unitId || !day.test(b.startDate) || !day.test(b.endDate) || b.endDate < b.startDate)
        return json({ error: 'Data booking belum lengkap' }, 400);
      const today = new Date(Date.now() + 7 * HOUR).toISOString().slice(0, 10);
      const gap = (from, to) => (Date.parse(to) - Date.parse(from)) / 864e5;
      if (b.startDate < today || gap(today, b.startDate) > MAXDAY) return json({ error: 'Tanggal sewa maksimal 30 hari dari hari ini' }, 400);
      if (gap(b.startDate, b.endDate) > MAXDAY) return json({ error: 'Lama sewa maksimal 30 hari' }, 400);
      if (waNum(b.wa).length < 10) return json({ error: 'Nomor WhatsApp tidak valid' }, 400);
      const all = await keys(env);
      if (all.some(({ metadata: m }) => live(m) && m.p && m.w === waNum(b.wa)))
        return json({ error: 'Nomor ini masih punya booking Menunggu' }, 429);
      const clash = all.some(({ metadata: m }) => live(m) && m.u === b.unitId &&
        b.startDate < end(m.s, m.e) && end(b.startDate, b.endDate) > m.s);
      if (clash) return json({ error: 'Unit sudah dipesan di tanggal tersebut' }, 409);
      b.code = `SZX-${b.startDate.replace(/-/g, '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      b.method = b.method === 'COD' ? 'COD' : 'Transfer Bank BCA';
      const base = b.method === 'COD' ? DP : b.total;
      const used = new Set(all.filter(k => live(k.metadata) && k.metadata.p).map(k => k.metadata.n));
      do { b.payNow = base + 1 + Math.floor(Math.random() * 999); } while (used.has(b.payNow));
      await save(env, b);
      return json({ code: b.code, payNow: b.payNow, expiresAt: expiry(b) });
    }

    if (path.startsWith('/api/file/')) {
      if (!isAdmin) return json({ error: 'Tidak diizinkan' }, 401);
      const [, , , code, kind] = path.split('/');
      if (!CAP[kind]) return json({ error: 'Jenis berkas salah' }, 400);
      if (M === 'PUT') {
        const b = await read(env, code);
        if (!b || !proofOk(body.data)) return json({ error: 'Berkas ditolak' }, 400);
        await putFile(env, code, kind, body.data);
        b[CAP[kind]] = true;
        await save(env, b);
        return json({ ok: true });
      }
      const data = await env.SEWAZX_KV.get(`f:${code}:${kind}`);
      return data ? json({ data }) : json({ error: 'Berkas belum ada atau sudah terhapus' }, 404);
    }

    if (path.startsWith('/api/booking/')) {
      const b = await read(env, path.split('/')[3].toUpperCase());
      if (!b) return json({ error: 'Booking tidak ditemukan' }, 404);
      if (M === 'PUT' && path.endsWith('/ktp')) {
        const set = (await env.SEWAZX_KV.get('state', 'json'))?.siteSettings;
        if (!set?.ktpOn || b.status !== 'Lunas' || !proofOk(body.data)) return json({ error: 'Upload KTP tidak diterima' }, 400);
        await putFile(env, b.code, 'ktp', body.data);
        b.hasKtp = true;
        await save(env, b);
        return json({ ok: true });
      }
      if (M === 'PUT') {
        if (!proofOk(body.paymentProof) || b.status !== 'Menunggu') return json({ error: 'Bukti ditolak: waktu bayar habis atau booking tidak aktif' }, 400);
        b.paymentProof = body.paymentProof;
        await save(env, b);
        return json({ ok: true });
      }
      const { paymentProof, ...pub } = b;
      return json({ ...pub, hasProof: !!(paymentProof || b.hasProof) });
    }

    if (path.startsWith('/api/state')) {
      if (M === 'GET') {
        const data = await env.SEWAZX_KV.get('state', 'json');
        if (!isAdmin) {
          const { updatedAt, fleet, siteSettings, promoTexts } = data || {};
          const busy = (await keys(env)).map(k => k.metadata).filter(live).map(({ u, s, e }) => ({ u, s, e }));
          return json({ updatedAt, fleet, siteSettings, promoTexts, busy });
        }
        const bookings = (await Promise.all((await keys(env)).map(k => read(env, k.name.slice(2))))).filter(Boolean)
          .map(b => ({ ...b, paymentProof: b.hasProof ? `file:${b.code}/proof` : b.paymentProof || '' }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(b.txDate).localeCompare(String(a.txDate)));
        return json(data || bookings.length ? { ...data, bookings } : {});
      }
      if (M === 'PUT') {
        if (!isAdmin) return json({ error: 'Tidak diizinkan' }, 401);
        const { bookings = [], deletedCodes = [], ...state } = body;
        await env.SEWAZX_KV.put('state', JSON.stringify(state));
        for (const b of bookings) {
          const old = await read(env, b.code);
          const next = { ...old, ...b, paymentProof: proofOk(b.paymentProof) && !old?.hasProof ? b.paymentProof : old?.paymentProof || '' };
          if (JSON.stringify(next) !== JSON.stringify(old)) await save(env, next);
        }
        for (const c of deletedCodes) {
          await env.SEWAZX_KV.delete('b:' + c);
          for (const k in CAP) await env.SEWAZX_KV.delete(`f:${c}:${k}`);
        }
        return json({ ok: true });
      }
    }
    return json({ error: 'Tidak ditemukan' }, 404);
  }
};
