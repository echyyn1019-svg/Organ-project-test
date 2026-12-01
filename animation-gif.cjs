"use strict";

/*!
Bundled GIF decoder: gifuct-js 2.1.2 and js-binary-schema-parser (MIT).

The MIT License (MIT)

Copyright (c) 2015 Matt Way

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

The MIT License (MIT)

Copyright (c) 2015 Matt Way

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
"use strict";var GifDecoder=(()=>{var _=(n,e)=>()=>(e||n((e={exports:{}}).exports,e),e.exports);var D=_(y=>{"use strict";Object.defineProperty(y,"__esModule",{value:!0});y.loop=y.conditional=y.parse=void 0;var J=function n(e,r){var t=arguments.length>2&&arguments[2]!==void 0?arguments[2]:{},a=arguments.length>3&&arguments[3]!==void 0?arguments[3]:t;if(Array.isArray(r))r.forEach(function(s){return n(e,s,t,a)});else if(typeof r=="function")r(e,t,a,n);else{var i=Object.keys(r)[0];Array.isArray(r[i])?(a[i]={},n(e,r[i],t,a[i])):a[i]=r[i](e,t,a,n)}return t};y.parse=J;var L=function(e,r){return function(t,a,i,s){r(t,a,i)&&s(t,e,a,i)}};y.conditional=L;var N=function(e,r){return function(t,a,i,s){for(var d=[],u=t.pos;r(t,a,i);){var l={};if(s(t,e,a,l),t.pos===u)break;u=t.pos,d.push(l)}return d}};y.loop=N});var G=_(f=>{"use strict";Object.defineProperty(f,"__esModule",{value:!0});f.readBits=f.readArray=f.readUnsigned=f.readString=f.peekBytes=f.readBytes=f.peekByte=f.readByte=f.buildStream=void 0;var Q=function(e){return{data:e,pos:0}};f.buildStream=Q;var E=function(){return function(e){return e.data[e.pos++]}};f.readByte=E;var V=function(){var e=arguments.length>0&&arguments[0]!==void 0?arguments[0]:0;return function(r){return r.data[r.pos+e]}};f.peekByte=V;var C=function(e){return function(r){return r.data.subarray(r.pos,r.pos+=e)}};f.readBytes=C;var W=function(e){return function(r){return r.data.subarray(r.pos,r.pos+e)}};f.peekBytes=W;var Y=function(e){return function(r){return Array.from(C(e)(r)).map(function(t){return String.fromCharCode(t)}).join("")}};f.readString=Y;var $=function(e){return function(r){var t=C(2)(r);return e?(t[1]<<8)+t[0]:(t[0]<<8)+t[1]}};f.readUnsigned=$;var ee=function(e,r){return function(t,a,i){for(var s=typeof r=="function"?r(t,a,i):r,d=C(e),u=new Array(s),l=0;l<s;l++)u[l]=d(t);return u}};f.readArray=ee;var re=function(e,r,t){for(var a=0,i=0;i<t;i++)a+=e[r+i]&&Math.pow(2,t-i-1);return a},te=function(e){return function(r){for(var t=E()(r),a=new Array(8),i=0;i<8;i++)a[7-i]=!!(t&1<<i);return Object.keys(e).reduce(function(s,d){var u=e[d];return u.length?s[d]=re(a,u.index,u.length):s[d]=a[u.index],s},{})}};f.readBits=te});var R=_(M=>{"use strict";Object.defineProperty(M,"__esModule",{value:!0});M.default=void 0;var x=D(),o=G(),I={blocks:function(e){for(var r=0,t=[],a=e.data.length,i=0,s=(0,o.readByte)()(e);s!==r&&s;s=(0,o.readByte)()(e)){if(e.pos+s>=a){var d=a-e.pos;t.push((0,o.readBytes)(d)(e)),i+=d;break}t.push((0,o.readBytes)(s)(e)),i+=s}for(var u=new Uint8Array(i),l=0,p=0;p<t.length;p++)u.set(t[p],l),l+=t[p].length;return u}},ne=(0,x.conditional)({gce:[{codes:(0,o.readBytes)(2)},{byteSize:(0,o.readByte)()},{extras:(0,o.readBits)({future:{index:0,length:3},disposal:{index:3,length:3},userInput:{index:6},transparentColorGiven:{index:7}})},{delay:(0,o.readUnsigned)(!0)},{transparentColorIndex:(0,o.readByte)()},{terminator:(0,o.readByte)()}]},function(n){var e=(0,o.peekBytes)(2)(n);return e[0]===33&&e[1]===249}),ae=(0,x.conditional)({image:[{code:(0,o.readByte)()},{descriptor:[{left:(0,o.readUnsigned)(!0)},{top:(0,o.readUnsigned)(!0)},{width:(0,o.readUnsigned)(!0)},{height:(0,o.readUnsigned)(!0)},{lct:(0,o.readBits)({exists:{index:0},interlaced:{index:1},sort:{index:2},future:{index:3,length:2},size:{index:5,length:3}})}]},(0,x.conditional)({lct:(0,o.readArray)(3,function(n,e,r){return Math.pow(2,r.descriptor.lct.size+1)})},function(n,e,r){return r.descriptor.lct.exists}),{data:[{minCodeSize:(0,o.readByte)()},I]}]},function(n){return(0,o.peekByte)()(n)===44}),ie=(0,x.conditional)({text:[{codes:(0,o.readBytes)(2)},{blockSize:(0,o.readByte)()},{preData:function(e,r,t){return(0,o.readBytes)(t.text.blockSize)(e)}},I]},function(n){var e=(0,o.peekBytes)(2)(n);return e[0]===33&&e[1]===1}),oe=(0,x.conditional)({application:[{codes:(0,o.readBytes)(2)},{blockSize:(0,o.readByte)()},{id:function(e,r,t){return(0,o.readString)(t.blockSize)(e)}},I]},function(n){var e=(0,o.peekBytes)(2)(n);return e[0]===33&&e[1]===255}),de=(0,x.conditional)({comment:[{codes:(0,o.readBytes)(2)},I]},function(n){var e=(0,o.peekBytes)(2)(n);return e[0]===33&&e[1]===254}),se=[{header:[{signature:(0,o.readString)(3)},{version:(0,o.readString)(3)}]},{lsd:[{width:(0,o.readUnsigned)(!0)},{height:(0,o.readUnsigned)(!0)},{gct:(0,o.readBits)({exists:{index:0},resolution:{index:1,length:3},sort:{index:4},size:{index:5,length:3}})},{backgroundColorIndex:(0,o.readByte)()},{pixelAspectRatio:(0,o.readByte)()}]},(0,x.conditional)({gct:(0,o.readArray)(3,function(n,e){return Math.pow(2,e.lsd.gct.size+1)})},function(n,e){return e.lsd.gct.exists}),{frames:(0,x.loop)([ne,oe,de,ae,ie],function(n){var e=(0,o.peekByte)()(n);return e===33||e===44})}],ue=se;M.default=ue});var K=_(F=>{"use strict";Object.defineProperty(F,"__esModule",{value:!0});F.deinterlace=void 0;var ce=function(e,r){for(var t=new Array(e.length),a=e.length/r,i=function(A,v){var c=e.slice(v*r,(v+1)*r);t.splice.apply(t,[A*r,r].concat(c))},s=[0,4,2,1],d=[8,8,4,2],u=0,l=0;l<4;l++)for(var p=s[l];p<a;p+=d[l])i(p,u),u++;return t};F.deinterlace=ce});var X=_(q=>{"use strict";Object.defineProperty(q,"__esModule",{value:!0});q.lzw=void 0;var le=function(e,r,t){var a=4096,i=-1,s=t,d,u,l,p,j,A,v,m,c,h,w,z,b,g,U,P,T=new Array(t),O=new Array(a),S=new Array(a),k=new Array(a+1);for(z=e,u=1<<z,j=u+1,d=u+2,v=i,p=z+1,l=(1<<p)-1,c=0;c<u;c++)O[c]=0,S[c]=c;var w,m,H,b,g,P,U;for(w=m=H=b=g=P=U=0,h=0;h<s;){if(g===0){if(m<p){w+=r[U]<<m,m+=8,U++;continue}if(c=w&l,w>>=p,m-=p,c>d||c==j)break;if(c==u){p=z+1,l=(1<<p)-1,d=u+2,v=i;continue}if(v==i){k[g++]=S[c],v=c,b=c;continue}for(A=c,c==d&&(k[g++]=b,c=v);c>u;)k[g++]=S[c],c=O[c];b=S[c]&255,k[g++]=b,d<a&&(O[d]=v,S[d]=b,d++,(d&l)===0&&d<a&&(p++,l+=d)),v=A}g--,T[P++]=k[g],h++}for(h=P;h<s;h++)T[h]=0;return T};q.lzw=le});var me=_(B=>{Object.defineProperty(B,"__esModule",{value:!0});B.decompressFrames=B.decompressFrame=B.parseGIF=void 0;var fe=xe(R()),pe=D(),ve=G(),ge=K(),ye=X();function xe(n){return n&&n.__esModule?n:{default:n}}var Be=function(e){var r=new Uint8Array(e);return(0,pe.parse)((0,ve.buildStream)(r),fe.default)};B.parseGIF=Be;var he=function(e){for(var r=e.pixels.length,t=new Uint8ClampedArray(r*4),a=0;a<r;a++){var i=a*4,s=e.pixels[a],d=e.colorTable[s]||[0,0,0];t[i]=d[0],t[i+1]=d[1],t[i+2]=d[2],t[i+3]=s!==e.transparentIndex?255:0}return t},Z=function(e,r,t){if(!e.image){console.warn("gif frame does not have associated image.");return}var a=e.image,i=a.descriptor.width*a.descriptor.height,s=(0,ye.lzw)(a.data.minCodeSize,a.data.blocks,i);a.descriptor.lct.interlaced&&(s=(0,ge.deinterlace)(s,a.descriptor.width));var d={pixels:s,dims:{top:e.image.descriptor.top,left:e.image.descriptor.left,width:e.image.descriptor.width,height:e.image.descriptor.height}};return a.descriptor.lct&&a.descriptor.lct.exists?d.colorTable=a.lct:d.colorTable=r,e.gce&&(d.delay=(e.gce.delay||10)*10,d.disposalType=e.gce.extras.disposal,e.gce.extras.transparentColorGiven&&(d.transparentIndex=e.gce.transparentColorIndex)),t&&(d.patch=he(d)),d};B.decompressFrame=Z;var be=function(e,r){return e.frames.filter(function(t){return t.image}).map(function(t){return Z(t,e.gct,r)})};B.decompressFrames=be});return me();})();
function inspectGif(bytes) {
  const maxPixels = 10_500_000;
  const fail = () => { throw new Error("온전한 GIF 애니메이션을 읽지 못했습니다."); };
  if (!(bytes instanceof Uint8Array) || bytes.length < 14 || bytes.length > 8 * 1024 * 1024) fail();
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (signature !== "GIF87a" && signature !== "GIF89a") fail();
  const u16 = p => bytes[p] + bytes[p + 1] * 256;
  const width = u16(6), height = u16(8);
  if (!width || !height || width > 1600 || height > 1600) fail();
  const globalTable = bytes[10] & 128 ? 3 * (2 << (bytes[10] & 7)) : 0;
  let pos = 13 + globalTable;
  let frames = 0;

  function blocks() {
    while (pos < bytes.length) {
      const size = bytes[pos++];
      if (size === 0) return;
      if (pos + size > bytes.length) fail();
      pos += size;
    }
    fail();
  }

  while (pos < bytes.length) {
    const tag = bytes[pos++];
    if (tag === 0x3b) {
      if (frames < 2) throw new Error("움직이는 프레임이 포함된 결과를 받지 못했습니다.");
      const paletteIndex = bytes[11] * 3;
      const background = paletteIndex + 2 < globalTable
        ? [bytes[13 + paletteIndex], bytes[14 + paletteIndex], bytes[15 + paletteIndex], 255]
        : [0, 0, 0, 0];
      return { width, height, frames, background };
    }
    if (tag === 0x21) {
      pos += 1;
      blocks();
      continue;
    }
    if (tag !== 0x2c || pos + 9 >= bytes.length) fail();
    const left = u16(pos), top = u16(pos + 2), w = u16(pos + 4), h = u16(pos + 6);
    const flags = bytes[pos + 8];
    if (!w || !h || left + w > width || top + h > height) fail();
    frames += 1;
    if (frames > 16 || width * height * frames > maxPixels) {
      throw new Error("생성된 애니메이션의 프레임 크기가 너무 큽니다.");
    }
    pos += 9 + (flags & 128 ? 3 * (2 << (flags & 7)) : 0);
    const codeSize = bytes[pos++];
    if (!(codeSize >= 2 && codeSize <= 8)) fail();
    blocks();
  }
  fail();
}

function decodeGifAnimation(bytes, collect = false) {
  const info = inspectGif(bytes);
  const gif = GifDecoder.parseGIF(bytes);
  const raw = gif.frames.filter(frame => frame.image);
  if (raw.length !== info.frames) throw new Error("서버가 반환한 애니메이션의 프레임 정보가 올바르지 않습니다.");

  const { width, height, background } = info;
  const surface = new Uint32Array(width * height);
  const transparent = raw.some(frame => frame.gce?.extras?.transparentColorGiven);
  const fillColor = transparent ? 0 : new Uint32Array(Uint8Array.from(background).buffer)[0];
  surface.fill(fillColor);
  const frames = [];
  let first;
  let moved = false;
  let duration = 0;
  let prior;

  for (const input of raw) {
    if (prior?.disposal === 3) {
      surface.set(prior.snapshot);
    } else if (prior?.disposal === 2) {
      const { left, top, width: pw, height: ph } = prior.dims;
      for (let y = top; y < top + ph; y++) surface.fill(fillColor, y * width + left, y * width + left + pw);
    }
    const frame = GifDecoder.decompressFrame(input, gif.gct, true);
    const { left, top, width: w, height: h } = frame.dims;
    if (frame.patch.byteLength !== w * h * 4) throw new Error("애니메이션 프레임을 해석할 수 없습니다.");
    const snapshot = frame.disposalType === 3 ? surface.slice() : null;
    const pixels = new Uint32Array(frame.patch.buffer, frame.patch.byteOffset, frame.patch.byteLength / 4);
    for (let y = 0; y < h; y++) {
      const to = (top + y) * width + left;
      const from = y * w;
      for (let x = 0; x < w; x++) {
        if (frame.patch[(from + x) * 4 + 3]) surface[to + x] = pixels[from + x];
      }
    }
    const delay = Math.max(20, Math.min(2000, frame.delay || 100));
    duration += delay;
    if (!first) first = surface.slice();
    else if (!moved) moved = surface.some((pixel, index) => pixel !== first[index]);
    if (collect) frames.push({ pixels: new Uint8ClampedArray(surface.slice().buffer), end: duration });
    prior = { dims: frame.dims, disposal: frame.disposalType, snapshot };
  }
  if (!moved) throw new Error("프레임에서 움직임이 확인되지 않았습니다. 새 애니메이션 생성을 다시 시도해 주세요.");
  return { width, height, frameCount: info.frames, duration, frames };
}

module.exports = { decodeGifAnimation };
