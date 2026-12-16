const {createPublicKey,verify}=require('node:crypto');
const {fetchMetadataBytes}=require('./update-acceleration.cjs');

const trustedKeys=[
  'MCowBQYDK2VwAyEAQQq54DtS0FwxHwCxsgEWP4YUE5ftOhGOIEmeTdDpazY=',
].map(key=>createPublicKey({key:Buffer.from(key,'base64'),type:'spki',format:'der'}));

function manifestMessage(version,name,bytes) {
  return Buffer.concat([Buffer.from(['Nook update v1',version,name,''].join('\0')),bytes]);
}
function validSignature(message,signature,keys=trustedKeys) {
  return signature.length===64&&keys.some(key=>verify(null,message,key,signature));
}
function signatureError() {
  return Object.assign(Error('更新清单签名验证失败'),{code:'ERR_UPDATE_SIGNATURE'});
}
async function fetchSignedManifest(url,version,fetchFile,token,keys) {
  const headers={'Cache-Control':'no-cache',Accept:'*/*'};
  const bytes=await fetchMetadataBytes(url,fetchFile,headers,token);
  const message=manifestMessage(version,url.pathname.split('/').pop(),bytes);
  let signature;
  try {
    signature=await fetchMetadataBytes(new URL(url.href+'.sig'),fetchFile,headers,token);
  } catch(error) {
    if(token?.cancelled||error.name==='CancellationError'||error.code==='ERR_UPDATER_DOWNLOAD_CANCELLED')throw error;
    throw signatureError();
  }
  if(!validSignature(message,signature,keys))throw signatureError();
  return bytes.toString('utf8');
}
module.exports={manifestMessage,validSignature,fetchSignedManifest,signatureError};
