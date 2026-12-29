// Local TinyASR bridge. API verified against the upstream web demo, 2026-12-29.
// No network after model preparation; no audio or transcript leaves this worker.
const ASSETS = new URL("../../vendor/tinyasr/", self.location.href);
const FILES = {
  "tinyasr.wasm": "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
  "silero_vad.onnx.gz": "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  "en-ru-uk.tzf.gz": "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53"
};
let api, model=0, session=0;
const bytes = () => new Uint8Array(api.memory.buffer);
function read(p) {
  if (!p) return "";
  const b=bytes(); let end=p;
  while (end<b.length && b[end]) end++;
  return new TextDecoder().decode(b.subarray(p,end));
}
function put(b) {
  const p=api.tinyasr_alloc(b.byteLength);
  if (!p) throw Error("Недостаточно памяти");
  bytes().set(b,p); return [p,b.byteLength];
}
const free = ([p,n]) => api.tinyasr_dealloc(p,n);
async function asset(name) {
  const res=await fetch(new URL(name,ASSETS),{credentials:"omit",redirect:"error"});
  if(!res.ok) throw Error("Не удалось загрузить модель ("+res.status+")");
  const buffer=await res.arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",buffer)), x=>x.toString(16).padStart(2,"0")).join("");
  if(hash!==FILES[name]) throw Error("Не совпадает контрольная сумма модели");
  if(!name.endsWith(".gz")) return buffer;
  return new Response(new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}
async function prepare() {
  if(model) return;
  const [wasm,vad,weights]=await Promise.all(Object.keys(FILES).map(asset));
  const result=await WebAssembly.instantiate(wasm,{env:{now:()=>performance.now()/1000}});
  api=result.instance.exports;
  const w=put(new Uint8Array(weights)), v=put(new Uint8Array(vad)), err=put(new Uint8Array(512));
  try {
    model=api.tinyasr_load(w[0],w[1],v[0],v[1],err[0],err[1]);
    if(!model) throw Error(read(err[0])||"Модель не загрузилась");
  } finally {free(w);free(v);free(err);}
}
function start(lang) {
  if (!model || session || !["ru","en","uk"].includes(lang)) throw Error("Не удалось начать запись");
  const l=put(new TextEncoder().encode(lang+"\0")), err=put(new Uint8Array(512));
  try {
    session=api.tinyasr_session_new(model,l[0],api.tinyasr_clock(),1,0,err[0],err[1]);
    if(!session) throw Error(read(err[0])||"Не удалось начать распознавание");
  } finally {free(l);free(err);}
}
function emit(p) {
  const events=JSON.parse(read(p)||"[]");
  self.postMessage({type:"events",events});
}
function push(pcm) {
  if(!session || !(pcm instanceof Float32Array) || pcm.length>16000) return;
  const data=put(new Uint8Array(pcm.buffer,pcm.byteOffset,pcm.byteLength));
  try {emit(api.tinyasr_session_push(session,data[0],pcm.length));}
  finally {free(data);}
}
function finish() {
  if(!session) return;
  try {emit(api.tinyasr_session_finish(session));}
  finally {api.tinyasr_session_free(session);session=0;}
}
let queue=Promise.resolve();
self.onmessage = ({data:m}) => {
  queue=queue.then(async()=>{
    try {
      if(m.type==="prepare") await prepare();
      else if(m.type==="start") start(m.lang);
      else if(m.type==="audio") push(m.pcm);
      else if(m.type==="finish") finish();
      else throw Error("Unknown speech command");
      if(m.id) self.postMessage({type:"reply",id:m.id});
    } catch(e) { self.postMessage({type:"error",id:m.id,message:e.message}); }
  });
};
