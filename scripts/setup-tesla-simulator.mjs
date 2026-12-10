import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {resolve, join} from 'node:path';

const directory=resolve(process.argv[2]??'.tesla-simulator-local');
mkdirSync(directory,{mode:0o700});
const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const pem=privateKey.export({type:'pkcs8',format:'pem'}).replaceAll('PRIVATE KEY','FLOWAD SIMULATOR P256 PRIVATE KEY');
const point=publicKey.export({type:'spki',format:'der'});
const fingerprint=createHash('sha256').update(point).digest('hex');
const token=(encoding='base64url')=>randomBytes(32).toString(encoding);
const values={
 TESLA_SIMULATOR_KEY_SHA256:fingerprint,
 TESLA_SIMULATOR_PAIRED_PUBLIC_KEY:point.subarray(-65).toString('base64url'),
 TESLA_SIMULATOR_PROXY_SECRET:token(),
 TESLA_SIMULATOR_FLEET_SECRET:token(),
 TESLA_SIMULATOR_ACCESS_CODE:token(),
 TESLA_SIMULATOR_ENCRYPTION_KEY:token('base64'),
};
const save=(name,text,mode=0o600)=>writeFileSync(join(directory,name),text,{mode,flag:'wx'});
// Docker's unprivileged UID reads the mounted file. The containing host
// directory is private and only this file is mounted read-only.
save('test-key.pem',pem,0o644);
save('settings.env',[
 'SIM_KEY_FILE='+join(directory,'test-key.pem'),
 ...Object.entries(values).map(([key,value])=>key+'='+value)
].join('\n')+'\n');
console.log('Created isolated simulator credentials in '+directory);
