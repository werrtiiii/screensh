// RTP removes OBU lengths to reduce overhead. WebCodecs expects the AV1
// low-overhead bitstream, with the length restored on every complete OBU.
function readLength(bytes,offset) {
  let size=0;
  for(let i=0;i<4&&offset+i<bytes.length;i++){
    const byte=bytes[offset+i];
    size+=(byte&127)*2**(7*i);
    if(!(byte&128))return {size,end:offset+i+1};
  }
}
function encodeLength(size) {
  const bytes=[];
  while(size>=128){bytes.push(128|(size&127));size>>>=7;}
  return Buffer.from([...bytes,size]);
}
function sequenceConfig(data) {
  let offset=0;
  const bits=count=>{
    if(offset+count>data.length*8)throw Error('invalid AV1 sequence header');
    let value=0;
    while(count--){value=value*2+((data[offset>>>3]>>(7-(offset&7)))&1);offset++;}
    return value;
  };
  const profile=bits(3);
  bits(1);
  const reduced=bits(1)===1;
  if(!reduced){
    if(bits(1)){
      bits(32);bits(32);
      if(bits(1)){
        let zeros=0;
        while(!bits(1))if(++zeros>=32)throw Error('invalid AV1 timing');
        bits(zeros);
      }
      if(bits(1)){bits(5);bits(32);bits(5);bits(5);}
    }
    bits(1);bits(5);bits(12);
  }
  const level=bits(5);
  const tier=!reduced&&level>7&&bits(1)?'H':'M';
  // OBS's shared output uses NV12 (8-bit).
  return {reduced,codec:`av01.${profile}.${String(level).padStart(2,'0')}${tier}.08`};
}

function unpackAV1(packets, track) {
  const obus=[];
  let fragments;
  for(const {payload} of packets){
    const flags=payload[0], count=(flags>>4)&3;
    if(payload.length<2||!!(flags&128)!==!!fragments)return;
    let offset=1,index=0;
    while(offset<payload.length){
      index++;
      let size=payload.length-offset;
      if(!count||index!==count){
        const length=readLength(payload,offset);
        if(!length)return;
        ({size,end:offset}=length);
      }
      if(!size||offset+size>payload.length)return;
      const piece=payload.subarray(offset,offset+size);
      offset+=size;
      const continues=offset===payload.length&&!!(flags&64);
      if(fragments&&index===1){
        fragments.push(piece);
        if(!continues){obus.push(Buffer.concat(fragments));fragments=null;}
      }else if(continues)fragments=[piece];
      else obus.push(piece);
    }
    if(count&&index!==count)return;
  }
  if(fragments||!obus.length)return;
  const chunks=[];
  let key=false, sequenceInUnit=false, frameSeen=false;
  for(const obu of obus){
    const headerSize=obu[0]&4?2:1;
    if(obu.length<headerSize||obu[0]&128)return;
    const type=(obu[0]>>3)&15;
    let offset=headerSize;
    if(obu[0]&2){
      const length=readLength(obu,offset);
      if(!length||length.end+length.size!==obu.length)return;
      offset=length.end;
    }
    const body=obu.subarray(offset);
    const header=Buffer.from(obu.subarray(0,headerSize));header[0]|=2;
    const chunk=Buffer.concat([header,encodeLength(body.length),body]);
    if(type===1){
      try { track.sequence={...sequenceConfig(body),chunk}; }
      catch { return; }
      sequenceInUnit=true;
    }
    if(!frameSeen&&(type===3||type===6)){
      if(!body.length)return;
      key=!!track.sequence&&(track.sequence.reduced||(body[0]&0xf0)===0x10);
      frameSeen=true;
    }
    chunks.push(chunk);
  }
  if(key&&!sequenceInUnit)chunks.unshift(track.sequence.chunk);
  return {data:Buffer.concat(chunks),key,codec:track.sequence?.codec};
}
module.exports={unpackAV1};
