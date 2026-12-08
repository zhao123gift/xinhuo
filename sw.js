/* ============================================================
   薪火·西行 —— 离线缓存
   展厅、教室、答辩现场的 wifi 都不太靠得住。断一下网，页面空白、
   讲解卡住，访客就走了。这里把页面本身和 35 段讲解音频存到本机：
   第一次打开时装好，之后即使完全断网也能正常参观、正常出声。

   策略：
   · 页面（导航）—— 先走网络拿最新版，失败回落本地，保证还能更新
   · 音频 mp3    —— 先查本地，命中直接播，省掉起播那一两秒空等
   · 其余静态    —— 同上，顺手回填
   ============================================================ */

/* v4：知识库索引换了（同义词 7→20 组、词表重建）。kb.json 走的是
   cache-first 且缓存键不带版本，不换 VER 的话，来过的访客会一直
   用本机那份旧索引检索，线上改了半天等于没改。 */
const VER   = 'xinhui-v127';
const ROOT  = new URL('./', self.location.href).href;          // https://xxx/
const IDX   = new URL('audio/index.json', self.location.href).href;
/* 知识库索引也进预缓存：断网时问答还能检索，
   否则只能退回内联的几十条全文，扩库以后就不够了 */
const KBIDX = new URL('kb/kb.json', self.location.href).href;
/* 讲解员的定妆图也得进预缓存：这是页面上最重的一块视觉，
   断网时如果它没存下来，讲解页只剩一片空地，人就没了 */
const IMG   = new URL('layers/head-real.webp', self.location.href).href;   /* v107：换成真人头像，别再预缓存插画 */
const CORE  = [ROOT, IDX, KBIDX, IMG];

/* ---------- 安装：先把壳存下来 ---------- */
self.addEventListener('install', e=>{
  self.skipWaiting();
  e.waitUntil((async()=>{
    const c = await caches.open(VER);
    for(const u of CORE){
      try{
        const r = await fetch(u, {cache:'reload'});
        if(r && r.ok) await c.put(u, r.clone());
      }catch(err){ /* 单个失败不影响整体 */ }
    }
  })());
});

/* ---------- 激活：清旧版、接管页面、静默预热全部音频 ---------- */
self.addEventListener('activate', e=>{
  e.waitUntil((async()=>{
    try{
      const keys = await caches.keys();
      await Promise.all(keys.filter(k=> k!==VER && k.indexOf('xinhui-')===0).map(k=> caches.delete(k)));
    }catch(err){}
    try{ await self.clients.claim(); }catch(err){}
    try{ await precacheAudio(); }catch(err){}
  })());
});

self.addEventListener('message', e=>{
  const d = e.data || {};
  if(d.type === 'skip' && self.skipWaiting) self.skipWaiting();
  if(d.type === 'precache'){
    e.waitUntil && e.waitUntil(precacheAudio().catch(()=>{}));
  }
});

/* ---------- 把 index.json 里列出的音频逐条拉下来 ---------- */
async function precacheAudio(){
  const c = await caches.open(VER);
  let j = null;
  try{
    const r = await fetch(IDX, {cache:'no-cache'});
    if(r && r.ok){ j = await r.json(); await c.put(IDX, r.clone()); }
  }catch(err){}
  if(!j){
    try{ const hit = await c.match(IDX); if(hit) j = await hit.json(); }catch(err){}
  }
  if(!j || !j.items) return 0;

  /* v46：r- 人物回答（66 段）也进预缓存，但排在最后、且只走两路并发——
     先让讲解和开场白装完，答问音频慢慢在后台补。断网时首次问到也要能出声。 */
  const all = Object.keys(j.items);
  const main = all.filter(k=> k.indexOf('r-') !== 0);
  const tail = all.filter(k=> k.indexOf('r-') === 0);
  const list = main.concat(tail).map(k=>({
    key: k,
    url: new URL('audio/' + k + '.mp3', self.location.href).href,
    tail: k.indexOf('r-') === 0
  }));
  let ok = 0, i = 0;

  /* 主队列三路并发：1.95MB 在展厅网里大约三四秒能装完，又不至于挤满带宽 */
  const lane = async ()=>{
    while(i < main.length){
      const it = list[i++];
      try{
        if(await c.match(it.url)){ ok++; continue; }
        const r = await fetch(it.url);
        if(r && r.ok){ await c.put(it.url, r.clone()); ok++; }
      }catch(err){ /* 断网或不存在，跳过 */ }
    }
  };
  await Promise.all([lane(), lane(), lane()]);

  /* 答问队列缓一缓再装（3.5s），别跟开场白和讲解抢首屏带宽 */
  if(tail.length){
    await new Promise(r=> setTimeout(r, 3500));
    let j2 = main.length;
    const lane2 = async ()=>{
      while(j2 < list.length){
        const it = list[j2++];
        try{
          if(await c.match(it.url)){ ok++; continue; }
          const r = await fetch(it.url);
          if(r && r.ok){ await c.put(it.url, r.clone()); ok++; }
        }catch(err){}
      }
    };
    await Promise.all([lane2(), lane2()]);
  }

  if(ok >= list.length){
    try{
      const cs = await self.clients.matchAll({includeUncontrolled:true});
      cs.forEach(cl=> cl.postMessage({type:'audio-cached', n:ok, total:list.length}));
    }catch(err){}
  }
  return ok;
}

/* ---------- 请求拦截 ---------- */
self.addEventListener('fetch', e=>{
  const req = e.request;
  if(req.method !== 'GET') return;

  let url;
  try{ url = new URL(req.url); }catch(err){ return; }
  if(url.origin !== self.location.origin) return;          // 第三方（云 SDK）不碰

  if(req.mode === 'navigate'){
    e.respondWith(networkFirst(req));
    return;
  }
  if(/\.mp3$/i.test(url.pathname)){
    e.respondWith(cacheFirst(req, url));
    return;
  }
  if(/\.(?:js|css|json|png|jpe?g|gif|svg|webp|woff2?|ttf|mp4)$/i.test(url.pathname)){
    e.respondWith(cacheFirst(req, url));
  }
});

/* 同一份文件不管带不带查询参数，都算同一份缓存 */
/* v111：保留查询参数。原来把 ?v= 吃掉，导致「带版本号也命中旧缓存」 */
function keyOf(url){ return url.origin + url.pathname + url.search; }

async function cacheFirst(req, url){
  const c = await caches.open(VER);
  const key = keyOf(url);
  const hit = await c.match(key);
  if(hit) return hit;
  try{
    const res = await fetch(req);
    if(res && res.ok && res.type === 'basic'){
      c.put(key, res.clone());
      if(/\.mp4$/i.test(url.pathname)) trimVideos(c).catch(()=>{});
    }
    return res;
  }catch(err){
    const back = await c.match(key);
    if(back) return back;
    throw err;
  }
}

/* v127：给视频缓存加个上限。
   108 段 × 约 700KB ≈ 80MB，全看完会一直堆在 Cache Storage 里；
   手机浏览器配额一紧就整体清缓存，反而第二遍更慢。
   超过 MAX_VIDEOS 段就把最早放进来的删掉（caches.keys() 是按插入顺序）。 */
const MAX_VIDEOS = 40;
async function trimVideos(c){
  const keys = await c.keys();
  const vids = keys.filter(k => /\.mp4$/i.test(new URL(k.url).pathname));
  if(vids.length <= MAX_VIDEOS) return;
  for(const k of vids.slice(0, vids.length - MAX_VIDEOS)){
    try{ await c.delete(k); }catch(e){}
  }
}

async function networkFirst(req){
  const c = await caches.open(VER);
  try{
    const res = await fetch(req);
    if(res && res.ok && res.type === 'basic') c.put(ROOT, res.clone());
    return res;
  }catch(err){
    const back = (await c.match(ROOT)) || (await c.match(new URL('index.html', ROOT).href));
    if(back) return back;
    return new Response(
      '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
      '<body style="margin:0;background:#150e0d;color:#efd9a6;font:16px/1.9 system-ui;display:grid;place-items:center;height:100vh;text-align:center">'+
      '<div><p style="font-size:20px;letter-spacing:.2em;color:#d8b46a">薪火·西行</p>'+
      '<p style="color:#b9a48d">这台设备还没有存好离线内容<br>请连上网再打开一次</p></div></body>',
      {status:200, headers:{'Content-Type':'text/html; charset=utf-8'}}
    );
  }
}
