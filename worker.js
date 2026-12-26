// Situs + API Sewa ZX dalam satu Worker
const json = (data, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export default {
  async fetch(req, env) {
    if (!new URL(req.url).pathname.startsWith('/api/state')) return env.ASSETS.fetch(req);

    const auth = req.headers.get('Authorization');
    const isAdmin = !!env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
    if (auth && !isAdmin) return json({ error: 'kata sandi salah' }, 401);

    if (req.method === 'GET') {
      const data = (await env.SEWAZX_KV.get('state', 'json')) || {};
      if (isAdmin) return json(data);
      // Pengunjung umum tidak menerima data booking/pelanggan dan servis
      const { updatedAt, fleet, siteSettings, promoTexts } = data;
      return json({ updatedAt, fleet, siteSettings, promoTexts });
    }
    if (req.method === 'PUT') {
      if (!isAdmin) return json({ error: 'tidak diizinkan' }, 401);
      await env.SEWAZX_KV.put('state', JSON.stringify(await req.json()));
      return json({ ok: true });
    }
    return json({ error: 'method' }, 405);
  }
};
