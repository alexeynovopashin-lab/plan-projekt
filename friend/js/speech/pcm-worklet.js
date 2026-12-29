// Area resampling: keep fractional source coverage across audio callbacks.
class SpeechPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio=sampleRate/16000; this.remaining=this.ratio; this.sum=0; this.buf=[];
    this.port.onmessage=({data})=>{
      if(data==="flush") {this.emit();this.port.postMessage("flushed");this.done=true;}
    };
  }
  emit() {
    if(this.buf.length) { const pcm=Float32Array.from(this.buf);this.buf=[];this.port.postMessage(pcm,[pcm.buffer]); }
  }
  process(inputs) {
    if(this.done) return false;
    const c=inputs[0]?.[0];
    if(!c) return true;
    for(const sample of c) {
      let left=1;
      while(left>1e-8) {
        const used=Math.min(left,this.remaining);
        this.sum+=sample*used; this.remaining-=used; left-=used;
        if(this.remaining<1e-8) {
          this.buf.push(this.sum/this.ratio);this.sum=0;this.remaining=this.ratio;
        }
      }
    }
    if(this.buf.length>=640) this.emit();
    return true;
  }
}
registerProcessor("speech-pcm",SpeechPCM);
