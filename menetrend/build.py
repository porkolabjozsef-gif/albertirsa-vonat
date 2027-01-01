import json,base64,re
st=open('/home/claude/mt/stations2.json').read()
html=open('src/index.html').read()
api=open('src/api.js').read()
man=json.dumps({"name":"Menetrendtervező","short_name":"Menetrend","start_url":"/","display":"standalone","background_color":"#2F4F6F","theme_color":"#2F4F6F","icons":[{"src":"/icon-192.png","sizes":"192x192","type":"image/png"},{"src":"/icon-512.png","sizes":"512x512","type":"image/png"},{"src":"/icon.svg","sizes":"any","type":"image/svg+xml"}]},ensure_ascii=False)
png={f'/icon-{n}.png':base64.b64encode(open(f'src/icon-{n}.png','rb').read()).decode() for n in (192,512)}
api=api.replace('export async function','async function')
w=api+'\nconst HTML = '+json.dumps(html,ensure_ascii=False)+';\nconst ICON = '+json.dumps(open('src/icon.svg').read())+';\nconst MANIFEST = '+json.dumps(man,ensure_ascii=False)+';\nconst STJ = '+json.dumps(st,ensure_ascii=False)+';\nconst PNG = '+json.dumps(png)+''';
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const ROUTES = { '/api/plan': plan, '/api/geo': geo, '/api/last': last, '/api/stop': stopCoord };
export default {
  async fetch(req) {
    const u = new URL(req.url);
    const fn = ROUTES[u.pathname];
    if (fn) { try { return J(await fn(u.searchParams)); } catch (e) { return J({ ok: false, error: String(e && e.message || e) }, 502); } }
    if (u.pathname === '/st.json') return new Response(STJ, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' } });
    if (u.pathname === '/manifest.json') return new Response(MANIFEST, { headers: { 'Content-Type': 'application/manifest+json' } });
    if (PNG[u.pathname]) return new Response(b64(PNG[u.pathname]), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=604800' } });
    if (u.pathname === '/icon.svg') return new Response(ICON, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400' } });
    if (u.pathname === '/') return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } });
    return new Response('Not found', { status: 404 });
  }
};
'''
open('out/worker.js','w').write(w)
print(len(w.encode()))
