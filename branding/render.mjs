// Rasterises an SVG in a running WebView2 (remote debugging on 9222): node render.mjs in.svg W H out.png
// The SVG is drawn straight at the target size, so small icons are rendered, not shrunk from a large bitmap.
import fs from 'node:fs';
const [, , src, W, H, out] = process.argv;
const list = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = list.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pend = new Map();
ws.onmessage = m => { const d = JSON.parse(m.data); pend.get(d.id)?.(d); pend.delete(d.id); };
await new Promise(r => ws.onopen = r);
const send = (method, params) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const svg = fs.readFileSync(src, 'utf8').replace(/width="\d+" height="\d+"/, `width="${W}" height="${H}"`);
const expr = `(async () => {
  const img = new Image(); img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
  await img.decode();
  const c = document.createElement('canvas'); c.width = ${W}; c.height = ${H};
  c.getContext('2d').drawImage(img, 0, 0, ${W}, ${H});
  return c.toDataURL('image/png');
})()`;
const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
const v = r.result.result?.value;
if (!v) { console.error(JSON.stringify(r.result).slice(0, 500)); process.exit(1); }
fs.writeFileSync(out, Buffer.from(v.split(',')[1], 'base64'));
console.log('rendered', out, W + 'x' + H);
ws.close(); process.exit(0);
