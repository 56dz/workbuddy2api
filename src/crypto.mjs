import crypto from 'node:crypto';
export function createVault(masterKey) {
  if(masterKey?.length !== 32) throw new Error('Invalid vault key');
  return {
    seal(value) { const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',masterKey,iv);const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return {v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:encrypted.toString('base64')}; },
    open(sealed) { if(sealed?.v!==1)throw new Error('Unsupported credential format');const decipher=crypto.createDecipheriv('aes-256-gcm',masterKey,Buffer.from(sealed.iv,'base64'));decipher.setAuthTag(Buffer.from(sealed.tag,'base64'));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.data,'base64')),decipher.final()]).toString('utf8')); }
  };
}
export function hashPassword(password,salt=crypto.randomBytes(16).toString('hex')) { const hash=crypto.scryptSync(String(password),salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex'); return `scrypt$${salt}$${hash}`; }
export function checkPassword(password,stored) { try { const [kind,salt,hash]=stored.split('$');if(kind!=='scrypt'||!salt||!hash)return false;const candidate=Buffer.from(hashPassword(password,salt).split('$')[2],'hex');return crypto.timingSafeEqual(candidate,Buffer.from(hash,'hex')); } catch{return false;} }
export function tokenHash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
export function token() { return crypto.randomBytes(32).toString('base64url'); }
