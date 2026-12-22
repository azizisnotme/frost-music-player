
(function(root){
const LR='https://lrclib.net/api',OVH='https://api.lyrics.ovh/v1',MUX='https://api.lrcmux.dev';
const enc=encodeURIComponent;
const noise=/\b(official|lyrics?|lyric video|music video|video|audio|visuali[sz]er|hd|hq|4k|mv|m\/v|remaster(?:ed)?(?: \d{4})?|explicit|clean|full song|full version|topic)\b/i;
const strip=s=>String(s||'').normalize('NFKD').replace(/[̀-ͯ]/g,'');

function cleanTitle(s){
  let t=String(s||'').replace(/\s*[\(\[]([^\)\]]*)[\)\]]/g,(m,inner)=>noise.test(inner)&&!/\b(feat|ft|with|version)\b/i.test(inner)?'':m);
  t=t.replace(/\s*\|.*$/,'').replace(/\s*[-–—]\s*(official|lyrics?|audio|video|topic).*$/i,'').replace(/\s+/g,' ').trim();
  return t||String(s||'').trim()}
const cleanArtist=s=>String(s||'').replace(/\s*[-–]\s*topic$/i,'').replace(/\s*(vevo|official|music|records|entertainment|tv|channel)$/gi,'').replace(/VEVO$/,'').replace(/\s+/g,' ').trim();
const primary=a=>String(a||'').split(/\s*(?:,|&|\band\b|\bx\b|\bfeat\.?\b|\bft\.?\b|\bwith\b)\s*/i)[0].trim();

const norm=s=>strip(s).toLowerCase().replace(/[\(\[][^\)\]]*[\)\]]/g,' ').replace(/&/g,' and ').replace(/[^a-z0-9À-￿]+/g,' ').replace(/\s+/g,' ').trim();
const toks=s=>norm(s).split(' ').filter(Boolean);
function overlap(a,b){const A=new Set(toks(a)),B=new Set(toks(b));if(!A.size||!B.size)return 0;let n=0;A.forEach(x=>B.has(x)&&n++);return n/Math.min(A.size,B.size)}
function titleScore(want,got){const w=norm(want),g=norm(got);if(!w||!g)return 0;if(w===g)return 1;if(w.includes(g)||g.includes(w))return .72;const o=overlap(w,g),j=o*Math.min(toks(w).length,toks(g).length)/Math.max(toks(w).length,toks(g).length);return j>=.7?.5:0}


function readings(t){
  const raw=String(t.title||''),ch=cleanArtist(t.artist),out=[],add=(ti,ar)=>{ti=String(ti||'').trim();ar=String(ar||'').trim();if(ti&&!out.some(o=>o[0]===ti&&o[1]===ar))out.push([ti,ar])};
  const ct=cleanTitle(raw),m=/^(.+?)\s+[-–—]\s+(.+)$/.exec(ct);
  if(m){add(cleanTitle(m[2]),primary(m[1]));add(cleanTitle(m[1]),primary(m[2]))}   
  add(ct,primary(ch));add(ct,ch);
  if(ct!==raw)add(raw,primary(ch));
  return out}
const first=a=>a.find(x=>x)||null;

const cache=new Map(),sleep=ms=>new Promise(r=>setTimeout(r,ms));


const LS='fos-lyr2',DAY=864e5,MAXK=80;
try{localStorage.removeItem('fos-lyr')}catch(e){}
const disk=()=>{try{return JSON.parse(localStorage.getItem(LS)||'{}')||{}}catch(e){return {}}};
const save=(key,v)=>{try{const d=disk();d[key]={v,t:Date.now()};const ks=Object.keys(d);if(ks.length>MAXK)ks.sort((a,b)=>d[a].t-d[b].t).slice(0,ks.length-MAXK).forEach(k=>delete d[k]);localStorage.setItem(LS,JSON.stringify(d))}catch(e){}};
async function find(t,sig,getJSON){
  const key=t.vid||t.id||t.title+'|'+t.artist;if(cache.has(key))return cache.get(key);
  {const d=disk()[key];if(d){if(d.v&&d.v.nf){if(Date.now()-d.t<DAY)return null}else if(d.v){cache.set(key,d.v);return d.v}}}
  const dur=Math.round((t.dur||0)/1000),R=readings(t),want=[...new Set(R.map(r=>r[0]))],arts=[...new Set(R.map(r=>r[1]).filter(Boolean))];
  for(const [ti,ar] of R.filter(r=>r[1]).slice(0,2)){
    let j;try{j=await getJSON(`${MUX}/get?artist=${enc(ar)}&title=${enc(ti)}${dur?'&duration='+dur:''}&format=json&level=word`,sig,9000)}
    catch(e){if(sig&&sig.aborted)throw e;if(/404/.test(String(e&&e.message)))continue;break}
    const m=fromMux(j,want.concat(t.title),dur);if(m){cache.set(key,m);save(key,m);return m}}
  let limited=false;
  const safe=async u=>{for(let k=0;k<2;k++){try{return await getJSON(u,sig,12000)}catch(e){if(sig&&sig.aborted)throw e;if(/429/.test(String(e&&e.message))){limited=true;if(k===0){await sleep(1100);continue}}else if(!/404/.test(String(e&&e.message)))limited=true;   /* no answer isn't "no lyrics": never remembered as such */return null}}return null};
  const cands=new Map(),take=a=>(Array.isArray(a)?a:a?[a]:[]).forEach(x=>{if(x&&x.id!=null&&(x.syncedLyrics||x.plainLyrics||x.instrumental)&&!cands.has(x.id))cands.set(x.id,x)});
  const rank=()=>[...cands.values()].map(c=>{
    const ts=Math.max(...want.map(w=>titleScore(w,c.trackName)),titleScore(t.title,c.trackName));
    let as=0;arts.forEach(a=>{as=Math.max(as,overlap(a,c.artistName||''))});as=Math.max(as,overlap(c.artistName||'',t.title)>=.5?.8:0);
    const dd=dur&&c.duration?Math.abs(c.duration-dur):99,ds=dd<=3?1:dd<=8?.8:dd<=15?.5:dd<=30?.2:0;
    return {c,ts,as,dd,score:3*ts+1.5*as+1.5*ds+(c.syncedLyrics?.4:0)}}).filter(x=>x.ts>=.5&&(x.as>=.5||(x.ts>=1&&x.dd<=10))).sort((a,b)=>b.score-a.score);
  const good=()=>{const b=rank()[0];return b&&b.c.syncedLyrics&&b.dd<=8&&b.ts>=.72&&b.as>=.5};   
  
  {const [ti,ar]=R.find(r=>r[1])||[want[0],''],jobs=[];
    R.filter(r=>r[1]).slice(0,2).forEach(([a,b])=>jobs.push(`${LR}/get?track_name=${enc(a)}&artist_name=${enc(b)}${dur?'&duration='+dur:''}`));
    if(ar)jobs.push(`${LR}/search?track_name=${enc(ti)}&artist_name=${enc(ar)}`);
    jobs.push(`${LR}/search?q=${enc(ti+(ar?' '+ar:''))}`,`${LR}/search?track_name=${enc(want[0])}`);
    await new Promise(res=>{let left=jobs.length;jobs.forEach(u=>safe(u).then(take).finally(()=>{left--;if(good()||!left)res()}))})}
  let out=null;const best=rank()[0];
  if(best){const c=best.c;
    if(c.instrumental&&!c.syncedLyrics&&!c.plainLyrics)out={instrumental:true,src:'LRCLIB'};
    else if(c.syncedLyrics&&best.dd<=15){const lines=parseLRC(c.syncedLyrics);if(lines.length>2)out={lines,synced:true,src:'LRCLIB'}}
    if(!out){const plain=c.plainLyrics||stripTimes(c.syncedLyrics);if(plain)out={lines:plainLines(plain),synced:false,src:'LRCLIB'}}}
  
  if(!out)for(const [ti,ar] of R.filter(r=>r[1]).slice(0,2)){
    const j=await safe(`${OVH}/${enc(primary(ar))}/${enc(ti)}`);
    if(j&&j.lyrics&&j.lyrics.trim().length>40){out={lines:plainLines(j.lyrics),synced:false,src:'lyrics.ovh'};break}}
  if(out){cache.set(key,out);save(key,out)}else if(!limited)save(key,{nf:true});
  else if(limited)throw Object.assign(new Error('lyrics services busy or unreachable'),{rate:true});   
  return out}
function fromMux(j,wants,dur){
  const m=j&&j.meta||{},tr=j&&j.track||{};
  if(m.instrumental)return {instrumental:true,src:'LRCMux'};
  if((m.level!=='word'&&m.level!=='line')||!Array.isArray(j.lines))return null;
  if(tr.title&&!wants.some(w=>titleScore(w,tr.title)>=.5))return null;
  if(dur&&tr.duration&&Math.abs(tr.duration-dur)>15)return null;
  const lines=j.lines.filter(l=>Number.isFinite(l.start)).map(l=>{const o={t:l.start/1e3,e:l.end/1e3,tx:String(l.text||'').trim()},w=m.level==='word'&&muxWords(o.tx,l.words);if(w)o.w=w;return o}).sort((a,b)=>a.t-b.t);
  return lines.length>2?{lines,synced:true,src:m.source&&m.source.name||'LRCMux'}:null}
function muxWords(tx,ws){
  if(!Array.isArray(ws)||!ws.length)return null;
  const out=[];let at=0;
  for(const x of ws){const s=String(x.text||'').trim(),t=x.start/1e3,e=x.end/1e3;if(!s)continue;const k=tx.indexOf(s,at);if(k<0||!(e>=t))return null;out.push({t,e,k});at=k+s.length}
  return out.length?out.map((w,i)=>({t:w.t,e:w.e,tx:tx.slice(i?w.k:0,i+1<out.length?out[i+1].k:tx.length)})):null}
// Plain LRC ([mm:ss.xx] per line) and enhanced LRC (<mm:ss.xx> before each word). Word times are only
// produced when the file really carries them; a word ends where the next one starts (or the line ends).
const TS=/<(\d+):(\d+(?:\.\d+)?)>/g;
function lrcWords(body,lineT){
  if(!/<\d+:\d+/.test(body))return null;
  const parts=[];let m,last=null,at=0;TS.lastIndex=0;
  while((m=TS.exec(body))){const pre=body.slice(at,m.index);if(last)last.tx+=pre;else if(pre.trim())parts.push({t:lineT,tx:pre});last={t:+m[1]*60+ +m[2],tx:''};parts.push(last);at=TS.lastIndex}
  if(last)last.tx+=body.slice(at);
  const w=parts.filter(p=>p.tx.length);
  if(!w.length)return null;
  w[0].tx=w[0].tx.replace(/^\s+/,'');w[w.length-1].tx=w[w.length-1].tx.replace(/\s+$/,'');
  return w.map((p,i)=>({t:p.t,e:i+1<w.length?w[i+1].t:0,tx:p.tx}))}
function parseLRC(s){const out=[];for(const ln of String(s).split('\n')){const m=[...ln.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];if(!m.length)continue;const body=ln.replace(/\[[^\]]*\]/g,'');
  m.forEach(x=>{const t=+x[1]*60+ +x[2],w=lrcWords(body,t),o={t,tx:body.replace(TS,'').replace(/\s+/g,' ').trim()};if(w)o.w=w;out.push(o)})}
  out.sort((a,b)=>a.t-b.t);
  out.forEach((l,i)=>{if(l.w){const nx=out[i+1];const last=l.w[l.w.length-1];if(!last.e)last.e=nx?nx.t:last.t+1}});
  return out}
const stripTimes=s=>s?String(s).split('\n').map(l=>l.replace(/\[[^\]]*\]/g,'').trim()).join('\n'):'';
const plainLines=s=>String(s).replace(/\r/g,'').split('\n').map(tx=>({t:0,tx:tx.trim()}));

const looksInstrumental=t=>/\b(instrumental|piano (?:version|cover|arrangement)|karaoke|backing track|no vocals|vocal[- ]?less|music box (?:version|cover)|orchestral version|type beat)\b/i.test(String(t||''));
// ---- sync maths (pure, so they can be tested without a player) ----
// Index of the line being sung at `now` seconds: the last line that has started; -1 before the first.
function lineAt(lines,now){let lo=0,hi=lines.length-1,i=-1;while(lo<=hi){const m=(lo+hi)>>1;if(lines[m].t<=now){i=m;lo=m+1}else hi=m-1}return i}
// Progress 0..1 of word k at `now`. A word ends at its own end time, else where the next word starts,
// else at the line's end. Words are never "stuck": anything before `now` is complete.
function wordEnd(line,k){const x=line.w[k];if(x.e>x.t)return x.e;const n=line.w[k+1];if(n)return n.t;return line.e>x.t?line.e:x.t+0.35}
function wordProgress(line,k,now){const x=line.w[k],e=wordEnd(line,k);return now<=x.t?0:now>=e?1:(now-x.t)/(e-x.t)}
const api={find,readings,cleanTitle,cleanArtist,parseLRC,fromMux,looksInstrumental,lineAt,wordProgress,wordEnd};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.FosLyrics=api;
})(typeof window!=='undefined'?window:globalThis);
