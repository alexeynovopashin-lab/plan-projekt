// Reusable local speech provider; independent of PlanProjekt data and sync.
export function speechText(words) {
  return words.map((w,i)=>w.text==="\n"||w.text==="\n\n"?w.text:(i&&!w.join?" ":"")+w.text).join("").trim();
}
export class Transcript {
  committed=[]; open=[]; tail=[];
  accept(events) {
    for(const e of events) {
      if(e.type==="commit") {this.committed.push(...e.words);this.open=[];this.tail=[];}
      else if(e.type==="replace") {this.committed=[...e.words];this.open=[];this.tail=[];}
      else if(e.type==="partial") {this.open=e.open||[];this.tail=e.tail||[];}
    }
    return speechText([...this.committed,...this.open,...this.tail]);
  }
}
// Only checks cache metadata; does not load or download the model.
export async function speechAssetsCached() {
  if(!globalThis.caches) return false;
  try {
    const base=new URL("../../vendor/tinyasr/",import.meta.url);
    return (await Promise.all(["tinyasr.wasm","silero_vad.onnx.gz","en-ru-uk.tzf.gz"].map(n=>caches.match(new URL(n,base))))).every(Boolean);
  } catch {return false;}
}
export class LocalSpeech {
  constructor({onText=()=>{},onError=()=>{},onLimit=()=>{},onInterrupt=()=>{}}={}) {
    this.onText=onText;this.onError=onError;this.onLimit=onLimit;this.onInterrupt=onInterrupt;
    this.worker=null;this.pending=new Map();this.seq=0;this.closed=false;this.ready=false;
  }
  async prepare() {
    if(this.closed) throw Error("Запись закрыта");
    if(this.ready) return;
    if(!globalThis.WebAssembly||!globalThis.DecompressionStream||!globalThis.crypto?.subtle||!navigator.mediaDevices?.getUserMedia)
      throw Error("Локальная диктовка недоступна в этом браузере");
    this.worker=new Worker(new URL("./tinyasr-worker.js",import.meta.url));
    this.worker.onmessage=({data:m})=>{
      if(m.type==="events") this.onText(this.transcript?.accept(m.events)||"");
      else if(m.type==="error"&&!m.id) this.onError(m.message);
      else {
        const p=this.pending.get(m.id);if(!p)return;
        clearTimeout(p.timer);this.pending.delete(m.id);
        m.type==="error"?p.reject(Error(m.message)):p.resolve();
      }
    };
    this.worker.onerror=()=>{this.onError("Локальный модуль распознавания остановился");this.close();};
    try {await this.request("prepare",{},120000);this.ready=true;}
    catch(e){this.close();throw e;}
  }
  request(type,data={},ms=30000) {
    if(!this.worker||this.closed) return Promise.reject(Error("Запись закрыта"));
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error("Распознавание не отвечает"));},ms);
      this.pending.set(id,{resolve,reject,timer});this.worker.postMessage({type,id,...data});
    });
  }
  async start(lang="ru") {
    if(this.closed||this.ctx) throw Error("Запись недоступна");
    this.transcript=new Transcript();this.samples=0;this.peak=0;this.capture=true;
    const ctx=this.ctx=new AudioContext();
    try {
      const preparing=this.prepare(); preparing.catch(()=>{});
      // Resume within the explicit microphone tap (including WebKit).
      const resume=ctx.resume(); resume.catch(()=>{});
      const stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:false,noiseSuppression:false,autoGainControl:false},video:false});
      if(this.closed||!this.capture){stream.getTracks().forEach(t=>t.stop());throw Error("Запись закрыта");}
      this.stream=stream;
      for(const track of stream.getAudioTracks()) track.addEventListener("ended",()=>{if(this.capture)this.onInterrupt();},{once:true});
      await resume;
      await preparing;
      await ctx.audioWorklet.addModule(new URL("./pcm-worklet.js",import.meta.url));
      await this.request("start",{lang});
      if(this.closed||!this.capture) throw Error("Запись закрыта");
      const source=ctx.createMediaStreamSource(stream), node=this.node=new AudioWorkletNode(ctx,"speech-pcm");
      const gain=ctx.createGain();gain.gain.value=0;source.connect(node);node.connect(gain);gain.connect(ctx.destination);
      node.port.onmessage=({data})=>{
        if(data==="flushed"){this.flush?.();return;}
        if(!this.capture||!(data instanceof Float32Array))return;
        this.samples+=data.length;for(const sample of data)this.peak=Math.max(this.peak,Math.abs(sample));
        this.worker?.postMessage({type:"audio",pcm:data},[data.buffer]);
        if(this.samples>=16000*120&&!this.limited){this.limited=true;this.onLimit();}
      };
      this.limited=false;
    } catch(e){this.close();throw e;}
  }
  async stop() {
    if(!this.capture)return;
    try {
      if(this.node) await new Promise(resolve=>{
        const timer=setTimeout(resolve,300);
        this.flush=()=>{clearTimeout(timer);resolve();};this.node.port.postMessage("flush");
      });
      this.capture=false;this.releaseMic();
      await this.request("finish",{},60000);
      if(this.samples>=16000 && this.peak<0.0001)throw Error("Микрофон не передал звук. Проверь выбранный вход");
      return speechText(this.transcript?.committed||[]);
    } finally {this.capture=false;this.releaseMic();}
  }
  releaseMic() {
    this.stream?.getTracks().forEach(t=>t.stop());this.stream=null;
    this.node?.disconnect();this.node=null;
    this.ctx?.close().catch(()=>{});this.ctx=null;
  }
  close() {
    this.closed=true;this.ready=false;this.capture=false;this.releaseMic();this.worker?.terminate();this.worker=null;
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error("Запись закрыта"));}
    this.pending.clear();
  }
}
