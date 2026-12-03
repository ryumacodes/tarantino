// Quantize to the transport grid. Close to an edge, match the phase of a
// recent draw one or more complete output frames ago.
export class PictureClock {
  private recent: {time:number;slot:number}[]=[];
  private revision?: number;
  constructor(private fps:number) {}
  sample(time:number, revision:number){
    const prior=this.recent[this.recent.length - 1];
    const period=1000/this.fps;
    if(revision!==this.revision || (prior && (time<prior.time || time-prior.time>Math.max(100,3*period)))){
      this.recent=[];
    }else if(prior?.time===time)return prior.slot;
    this.revision=revision;
    const phase=time/period, nearest=Math.round(phase);
    let slot=Math.floor(phase+1e-8);
    const tolerance=Math.min(2,period/8);
    // A draw can land just beyond the edge tolerance while still arriving
    // one period after its predecessor. Preserve the established phase
    // within a quarter frame when that measured cadence agrees.
    const consecutive = prior && Math.abs(time-prior.time-period)<=2*tolerance;
    const edgeTolerance = consecutive ? 2*tolerance : tolerance;
    if(Math.abs(time-nearest*period)<=edgeTolerance){
      for(let i=this.recent.length-1;i>=0;i--){
        const p=this.recent[i],elapsed=time-p.time,step=Math.round(elapsed/period);
        if(step<1 || Math.abs(elapsed-step*period)>2*tolerance)continue;
        const predicted=p.slot+step;
        if(predicted===nearest || predicted===nearest-1)slot=predicted;
        break;
      }
    }
    if(this.recent.length)slot=Math.max(slot,this.recent[this.recent.length - 1]!.slot);
    this.recent.push({time,slot});
    if(this.recent.length>12)this.recent.shift();
    return slot;
  }
}
