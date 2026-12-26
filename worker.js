// Situs + API Sewa ZX
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const clean = v => String(v ?? '').replace(/[<>"'`\\]/g, '').slice(0, 400);
const proofOk = p => typeof p === 'string' && p.length < 1500000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(p);
const FIELDS = ['txDate','name','wa','identityNote','unitId','unitName','startDate','endDate','handover','city','address','mapLink','method'];
const NUMS = ['dailyRate','days','distanceKm','estDeliveryFee','total'];
const meta = b => ({ u: b.unitId, s: b.startDate, e: b.endDate, x: b.status === 'Dibatalkan' });
const save = (env, b) => env.SEWAZX_KV.put('b:' + b.code, JSON.stringify(b), { metadata: meta(b) });
const read = (env, code) => env.SEWAZX_KV.get('b:' + code, 'json');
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

    if (path === '/api/booking' && M === 'POST') {
      const b = { status: 'Menunggu', paymentProof: '', createdAt: Date.now() };
      FIELDS.forEach(f => b[f] = clean(body[f]));
      NUMS.forEach(f => b[f] = Number(body[f]) || 0);
      if (!/^https:\/\//.test(b.mapLink)) b.mapLink = '';
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if (!b.name || !b.wa || !b.unitId || !day.test(b.startDate) || !day.test(b.endDate) || b.endDate < b.startDate)
        return json({ error: 'Data booking belum lengkap' }, 400);
      const clash = (await keys(env)).some(({ metadata: m }) => m && !m.x && m.u === b.unitId &&
        b.startDate < end(m.s, m.e) && end(b.startDate, b.endDate) > m.s);
      if (clash) return json({ error: 'Unit sudah dipesan di tanggal tersebut' }, 409);
      b.code = `SZX-${b.startDate.replace(/-/g, '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      await save(env, b);
      return json({ code: b.code });
    }

    if (path.startsWith('/api/booking/')) {
      const b = await read(env, path.split('/')[3].toUpperCase());
      if (!b) return json({ error: 'Booking tidak ditemukan' }, 404);
      if (M === 'PUT') {
        if (!proofOk(body.paymentProof) || b.status !== 'Menunggu') return json({ error: 'Bukti ditolak' }, 400);
        b.paymentProof = body.paymentProof;
        await save(env, b);
        return json({ ok: true });
      }
      const { paymentProof, ...pub } = b;
      return json(pub);
    }

    if (path.startsWith('/api/state')) {
      if (M === 'GET') {
        const data = await env.SEWAZX_KV.get('state', 'json');
        if (!isAdmin) {
          const { updatedAt, fleet, siteSettings, promoTexts } = data || {};
          const busy = (await keys(env)).map(k => k.metadata).filter(m => m && !m.x).map(({ u, s, e }) => ({ u, s, e }));
          return json({ updatedAt, fleet, siteSettings, promoTexts, busy });
        }
        const bookings = (await Promise.all((await keys(env)).map(k => env.SEWAZX_KV.get(k.name, 'json')))).filter(Boolean)
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(b.txDate).localeCompare(String(a.txDate)));
        return json(data || bookings.length ? { ...data, bookings } : {});
      }
      if (M === 'PUT') {
        if (!isAdmin) return json({ error: 'Tidak diizinkan' }, 401);
        const { bookings = [], deletedCodes = [], ...state } = body;
        await env.SEWAZX_KV.put('state', JSON.stringify(state));
        for (const b of bookings) {
          const old = await read(env, b.code);
          const next = { ...old, ...b, paymentProof: b.paymentProof || old?.paymentProof || '' };
          if (JSON.stringify(next) !== JSON.stringify(old)) await save(env, next);
        }
        for (const c of deletedCodes) await env.SEWAZX_KV.delete('b:' + c);
        return json({ ok: true });
      }
    }
    return json({ error: 'Tidak ditemukan' }, 404);
  }
};
