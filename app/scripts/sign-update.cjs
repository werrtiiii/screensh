const fs=require('node:fs'),path=require('node:path');
const {createPrivateKey,sign}=require('node:crypto');
const {manifestMessage,validSignature}=require('../main/update-signature.cjs');

function signUpdate(dist,version,pem,keys) {
  if(!pem)throw Error('UPDATE_SIGNING_KEY is required');
  const key=createPrivateKey(pem);
  if(key.asymmetricKeyType!=='ed25519')throw Error('Expected Ed25519 signing key');
  const indexes=fs.readdirSync(dist).filter(name=>name.endsWith('-hotfix.json'));
  for(const name of ['latest.yml',...indexes]){
    const file=path.join(dist,name),bytes=fs.readFileSync(file);
    const info=name==='latest.yml'?require('js-yaml').load(bytes.toString('utf8')):JSON.parse(bytes);
    if(info.version!==version||name!=='latest.yml'&&name!=='ScreenSh-'+version+'-hotfix.json')
      throw Error('Unexpected manifest version: '+name);
    const message=manifestMessage(version,name,bytes);
    const signature=sign(null,message,key);
    if(!validSignature(message,signature,keys))throw Error('Signing key is not trusted by this client');
    fs.writeFileSync(file+'.sig',signature);
  }
}
if(require.main===module)signUpdate(path.resolve(__dirname,'../dist'),require('../package.json').version,process.env.UPDATE_SIGNING_KEY);
module.exports={signUpdate};
