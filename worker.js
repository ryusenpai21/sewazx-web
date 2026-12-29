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
const putFile = (env, code, kind, data) => env.SEWAZX_KV.put(`f:${code}:${kind}`, data, { expirationTtl: TTL });
const end = (s, e) => e > s ? e : new Date((Date.parse(s) || 0) + 864e5).toISOString().slice(0, 10);
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const rows = async (env, sql, ...args) => (await q(env, sql, ...args).all()).results;
const view = r => {
  const b = JSON.parse(r.data);
  const batas = expiry(b);
  if ((r.exp && r.exp < Date.now()) || (batas && batas < Date.now())) b.status = 'Dibatalkan';
  return b;
};
const read = async (env, code) => {
  const r = (await rows(env, 'SELECT data, exp FROM bookings WHERE code = ?', code))[0];
  return r ? view(r) : null;
};
const COLS = ['code', 'unit', 'start', 'ee', 'status', 'wa', 'pay', 'created', 'exp', 'data'];
// Simpan banyak booking sekaligus dalam satu perintah
async function upsert(env, list, keepOld = false) {
  const out = [];
  for (const item of list) {
    if (!item?.code) continue;
    const b = { ...item };
    if (proofOk(b.paymentProof)) { await putFile(env, b.code, 'proof', b.paymentProof); b.hasProof = true; }
    delete b.paymentProof;
    for (const k of Object.values(CAP)) if (!b[k]) delete b[k];
    out.push({ code: b.code, unit: b.unitId || '', start: b.startDate || '', ee: end(b.startDate, b.endDate), status: b.status || 'Menunggu',
      wa: waNum(b.wa || ''), pay: b.payNow || 0, created: b.createdAt || Date.parse(b.txDate) || 0, exp: expiry(b), data: JSON.stringify(b) });
  }
  // status Lunas/Dibatalkan tidak bisa mundur ke Menunggu oleh data lama
  const stale = "excluded.status = 'Menunggu' AND bookings.status <> 'Menunggu'";
  const conflict = keepOld ? 'DO NOTHING' : `DO UPDATE SET unit = excluded.unit, start = excluded.start, ee = excluded.ee, wa = excluded.wa, pay = excluded.pay,
    status = CASE WHEN ${stale} THEN bookings.status ELSE excluded.status END,
    exp = CASE WHEN (${stale}) OR json_extract(bookings.data, '$.hasProof') THEN 0 ELSE excluded.exp END,
    data = CASE WHEN ${stale} THEN json_set(json_patch(bookings.data, excluded.data), '$.status', bookings.status) ELSE json_patch(bookings.data, excluded.data) END`;
  for (let i = 0; i < out.length; i += 300)
    await q(env, `INSERT INTO bookings (${COLS}) SELECT ${COLS.map(c => `json_extract(value, '$.${c}')`)} FROM json_each(?) WHERE true ON CONFLICT(code) ${conflict}`,
      JSON.stringify(out.slice(i, i + 300))).run();
}
const mark = (env, code, kind) => q(env, `UPDATE bookings SET data = json_set(data, '$.${CAP[kind]}', json('true'))${kind === 'proof' ? ', exp = 0' : ''} WHERE code = ?`, code).run().then(() => kind === 'proof' &&
  q(env, "UPDATE bookings SET data = json_set(data, '$.proofAt', ?) WHERE code = ?", Date.now(), code).run());
let ready = false;
async function setup(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS bookings (code TEXT PRIMARY KEY, unit TEXT, start TEXT, ee TEXT, status TEXT, wa TEXT, pay INTEGER, created INTEGER, exp INTEGER, data TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS bk_unit ON bookings (unit, status)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY)')
  ]);
  // pindahkan booking lama dari KV, sekali saja (data KV dibiarkan sebagai cadangan)
  if (!(await rows(env, "SELECT k FROM meta WHERE k = 'migrated'")).length) {
    const old = []; let cursor;
    do {
      const r = await env.SEWAZX_KV.list({ prefix: 'b:', cursor });
      for (const k of r.keys) { const b = await env.SEWAZX_KV.get(k.name, 'json'); if (b) old.push(b); }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    await upsert(env, old, true);
    await q(env, "INSERT OR IGNORE INTO meta VALUES ('migrated')").run();
  }
  // perbaiki booking lama yang batas waktunya kosong
  await q(env, `UPDATE bookings SET exp = json_extract(data, '$.createdAt') + 3600000 WHERE status = 'Menunggu' AND exp = 0
    AND json_extract(data, '$.createdAt') > 0 AND coalesce(json_extract(data, '$.hasProof'), 0) = 0`).run();
  ready = true;
}

const sidik = async (salt, sandi) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + sandi)))].map(x => x.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    const auth = req.headers.get('Authorization');
    const isAdmin = !!env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
    // akun tim dibuat Owner; token = "nama:sandi"
    let tim;
    if (auth && !isAdmin && auth.includes(':')) {
      const token = auth.slice(7), i = token.indexOf(':');
      const u = ((await env.SEWAZX_KV.get('team', 'json')) || {})[token.slice(0, i).toLowerCase()];
      if (u && u.hash === await sidik(u.salt, token.slice(i + 1))) tim = u.nama;
    }
    const masuk = isAdmin || !!tim;
    if (auth && !masuk) return json({ error: 'Kata sandi salah' }, 401);
    const M = req.method;
    if (!env.DB) return json({ error: 'Database D1 belum terhubung (binding DB)' }, 500);
    await setup(env);
    let body = {};
    if ((M === 'POST' || M === 'PUT') && path !== '/api/team') {
      try { body = await req.json(); } catch { return json({ error: 'Data tidak valid' }, 400); }
    }

    if (path === '/api/config') return json({ siteKey: env.TURNSTILE_SECRET ? env.TURNSTILE_SITEKEY || '' : '' });

    if (path === '/api/team') {
      if (!isAdmin) return json({ error: 'Hanya Owner' }, 403);
      const team = (await env.SEWAZX_KV.get('team', 'json')) || {};
      if (M === 'GET') return json({ team: Object.values(team).map(u => u.nama) });
      let data; try { data = await req.json(); } catch { return json({ error: 'Data tidak valid' }, 400); }
      const nama = String(data.nama || '').trim(), key = nama.toLowerCase();
      if (!/^[A-Za-z0-9 _.-]{2,20}$/.test(nama)) return json({ error: 'Nama 2-20 huruf/angka' }, 400);
      if (M === 'DELETE') delete team[key];
      else if (M === 'PUT') {
        const sandi = String(data.sandi || '');
        if (!/^[!-~]{6,64}$/.test(sandi)) return json({ error: 'Sandi 6-64 karakter tanpa spasi' }, 400);
        const salt = crypto.randomUUID();
        team[key] = { nama, salt, hash: await sidik(salt, sandi) };
      } else return json({ error: 'method' }, 405);
      await env.SEWAZX_KV.put('team', JSON.stringify(team));
      return json({ ok: true });
    }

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
      // batas booking hari yang sama: 21.00 ambil di garasi, 20.00 diantar
      const batasJam = b.handover === 'Kirim Unit' ? 20 : 21;
      if (b.startDate === today && new Date(Date.now() + 7 * HOUR).getUTCHours() >= batasJam)
        return json({ error: `Booking hari ini ditutup pukul ${batasJam}.00 WIB, pilih mulai besok` }, 400);
      if (b.startDate < today || gap(today, b.startDate) > MAXDAY) return json({ error: 'Tanggal sewa maksimal 30 hari dari hari ini' }, 400);
      if (gap(b.startDate, b.endDate) > MAXDAY) return json({ error: 'Lama sewa maksimal 30 hari' }, 400);
      if (waNum(b.wa).length < 10) return json({ error: 'Nomor WhatsApp tidak valid' }, 400);
      b.method = b.method === 'COD' ? 'COD' : 'Transfer Bank BCA';
      const base = b.method === 'COD' ? DP : b.total;
      b.payNow = base; // tanpa kode unik
      b.code = `SZX-${b.startDate.replace(/-/g, '')}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      delete b.paymentProof;
      const row = [b.code, b.unitId, b.startDate, end(b.startDate, b.endDate), b.status, waNum(b.wa), b.payNow, b.createdAt, expiry(b), JSON.stringify(b)];
      const active = "status <> 'Dibatalkan' AND (exp = 0 OR exp > ?)";
      const res = await q(env, `INSERT INTO bookings (${COLS}) SELECT ${COLS.map(() => '?')}
        WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE ${active} AND ((unit = ? AND start < ? AND ee > ?) OR (status = 'Menunggu' AND wa = ?)))`,
        ...row, Date.now(), b.unitId, row[3], b.startDate, row[5]).run();
      if (!res.meta.changes) {
        const sameWa = (await rows(env, `SELECT code FROM bookings WHERE ${active} AND status = 'Menunggu' AND wa = ?`, Date.now(), row[5])).length;
        return sameWa ? json({ error: 'Nomor ini masih punya booking Menunggu' }, 429) : json({ error: 'Unit sudah dipesan di tanggal tersebut' }, 409);
      }
      return json({ code: b.code, payNow: b.payNow, expiresAt: expiry(b), createdAt: b.createdAt });
    }

    if (path.startsWith('/api/file/')) {
      if (!masuk) return json({ error: 'Tidak diizinkan' }, 401);
      const [, , , code, kind] = path.split('/');
      if (!isAdmin) {
        const b = await read(env, code);
        const hariIni = new Date(Date.now() + 7 * HOUR).toISOString().slice(0, 10);
        const serahTerima = b?.status === 'Lunas' && hariIni >= b.startDate && hariIni <= b.endDate;
        if (!(kind === 'serah' || (kind === 'ktp' && M === 'GET' && serahTerima)))
          return json({ error: kind === 'ktp' ? 'KTP hanya bisa dilihat saat masa serah terima' : 'Hanya Owner' }, 403);
      }
      if (!CAP[kind]) return json({ error: 'Jenis berkas salah' }, 400);
      if (M === 'PUT') {
        const b = await read(env, code);
        if (!b || !proofOk(body.data)) return json({ error: 'Berkas ditolak' }, 400);
        await putFile(env, code, kind, body.data);
        await mark(env, code, kind);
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
        await mark(env, b.code, 'ktp');
        return json({ ok: true });
      }
      if (M === 'PUT') {
        if (!proofOk(body.paymentProof) || b.status !== 'Menunggu') return json({ error: 'Bukti ditolak: waktu bayar habis atau booking tidak aktif' }, 400);
        await putFile(env, b.code, 'proof', body.paymentProof);
        await mark(env, b.code, 'proof');
        return json({ ok: true });
      }
      const { paymentProof, videoSerah, videoKembali, ...pub } = b;
      return json({ ...pub, hasProof: !!(paymentProof || b.hasProof) });
    }

    if (path.startsWith('/api/state')) {
      if (M === 'GET') {
        const data = await env.SEWAZX_KV.get('state', 'json');
        if (!masuk) {
          const { updatedAt, fleet, siteSettings, promoTexts } = data || {};
          const busy = await rows(env, "SELECT unit AS u, start AS s, ee AS e, exp AS h, CASE WHEN status = 'Lunas' THEN 'sewa' WHEN exp > 0 THEN 'hold' ELSE 'verif' END AS k FROM bookings WHERE status <> 'Dibatalkan' AND (exp = 0 OR exp > ?)", Date.now());
          return json({ updatedAt, fleet, siteSettings, promoTexts, busy });
        }
        const bookings = (await rows(env, 'SELECT data, exp FROM bookings ORDER BY created DESC'))
          .map(view).map(b => ({ ...b, paymentProof: b.hasProof ? `file:${b.code}/proof` : '' }));
        return json({ ...(data || bookings.length ? { ...data, bookings } : {}), role: isAdmin ? 'owner' : 'tim' });
      }
      if (M === 'PUT') {
        if (!masuk) return json({ error: 'Tidak diizinkan' }, 401);
        const { bookings = [], deletedCodes = [], role, ...state } = body;
        if (!isAdmin) {
          // Tim hanya boleh: status unit, catatan servis, dan link video
          const cur = (await env.SEWAZX_KV.get('state', 'json')) || {};
          for (const u of cur.fleet || []) {
            const x = (state.fleet || []).find(f => f.id === u.id);
            if (!x) continue;
            u.status = x.status === 'Servis' ? 'Servis' : 'Tersedia';
            u.kembali = x.kembali; u.siap = x.siap;
          }
          if (Array.isArray(state.serviceLogs)) cur.serviceLogs = state.serviceLogs;
          await env.SEWAZX_KV.put('state', JSON.stringify(cur));
          for (const b of bookings) for (const k of ['videoSerah', 'videoKembali'])
            if (typeof b[k] === 'string') await q(env, `UPDATE bookings SET data = json_set(data, '$.${k}', ?) WHERE code = ?`, clean(b[k]), b.code).run();
          return json({ ok: true });
        }
        await env.SEWAZX_KV.put('state', JSON.stringify(state));
        await upsert(env, bookings);
        if (deletedCodes.length) {
          await q(env, 'DELETE FROM bookings WHERE code IN (SELECT value FROM json_each(?))', JSON.stringify(deletedCodes)).run();
          for (const c of deletedCodes) for (const k in CAP) await env.SEWAZX_KV.delete(`f:${c}:${k}`);
        }
        return json({ ok: true });
      }
    }
    return json({ error: 'Tidak ditemukan' }, 404);
  }
};
