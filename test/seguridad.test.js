// Carga los servicios reales con una BD falsa (nada sale a la red ni a producción).
const R=require('path').join(__dirname,'..')+'/';const M=require('module');const path=require('path');
process.env.JWT_SECRET='prueba';process.env.DATABASE_URL='postgres://falsa';process.env.SUPABASE_URL='https://falsa.test';process.env.SUPABASE_SERVICE_ROLE_KEY='x';process.env.PUSH_SCHEDULER='off';
const sql=[];let debe=false;const red=[];
class Pool{on(){}async connect(){return{query:this.query.bind(this),release(){}}}async query(q,p){sql.push(q);
 if(/FROM usuarios WHERE lower\(usuario\)/.test(q))return{rows:[{id:1,usuario:'sup',nombre:'SUP X',rol:'admin',sede:'todas',activo:true,debe_cambiar_password:debe,password_hash:'$2a$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu',password_cambiada_en:null}]};
 if(/FROM push_config/.test(q)){const k=Pool.k;return{rows:[{clave:'vapid_publica',valor:k.publicKey},{clave:'vapid_privada',valor:k.privateKey}]}}
 if(/SELECT \* FROM control_supervisor/.test(q))return{rows:[{id:1,fotos:JSON.stringify(['12/0.jpg','../../../bucket/x/empty'])}]};
 return{rows:[{id:7,n:1,m:0}],rowCount:1}}}
const L=M._load;M._load=function(n,...a){if(n==='pg')return{Pool,Client:Pool};if(n==='dotenv')return{config(){}};return L.call(this,n,...a)};
const rq=M.createRequire(R+'server.js');Pool.k=rq('web-push').generateVAPIDKeys();
const f0=global.fetch;global.fetch=async(u,o)=>{if(String(u).startsWith('http://localhost'))return f0(u,o);red.push(String(u));return{ok:true,json:async()=>({signedURL:'/firmada'}),text:async()=>''}};
const sec=rq('./services/_security');const app=rq('express')();for(const s of['sheets','ventas','gestion','aula'])app.use('/'+s,rq('./services/'+s));
const s=app.listen(0,async()=>{const b='http://localhost:'+s.address().port;let mal=0;
const ok=(n,c,x='')=>{if(!c)mal++;console.log(c?'OK  ':'MAL ',n,x)};
const t=sec.firmarToken({usuario:'sup',rol:'admin'});
const go=async(m,u,body,tok=t)=>{const r=await fetch(b+u,{method:m,headers:{'Content-Type':'application/json',...(tok?{Authorization:'Bearer '+tok}:{})},body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body)});return{s:r.status,j:await r.json().catch(()=>null)}};
const J='data:image/jpeg;base64,AAAA',grande='{"a":"'+'x'.repeat(3e6)+'"}';let r;
for(const x of['sheets','ventas','gestion','aula']){r=await go('POST','/'+x+'/nada','{mal',null);ok(x+' sin sesión: pide sesión sin leer el cuerpo',r.s===401,r.s)}
r=await go('POST','/sheets/auth/login',grande,null);ok('login con 3 MB rechazado',r.s===413,r.s);
r=await go('POST','/sheets/auth/login',{usuario:'sup',password:'nope'},null);ok('login normal lee los datos',r.s===401&&/Credenciales/.test(r.j.message),r.s);
r=await go('POST','/sheets/auth/recuperar',{usuario:'sup'},null);ok('recuperar clave sigue',r.s===200,r.s);
r=await go('POST','/gestion/control-supervisor',{tipo_control:'GESTION',dni_cliente:'1',estado_gestion:'X',comentario:'y'.repeat(3e6),fotos:[J]});ok('control con foto y 3 MB se guarda',r.s===200,r.s);
ok('foto sube a su carpeta',red.some(u=>/object\/supervisor-fotos\/7\/0\.jpg$/.test(u)));
for(const f of[['../../../bucket/x/empty'],['12/0.jpg'],['data:text/html;base64,AA'],[null],'texto']){const n=red.length,q=sql.filter(x=>/INSERT INTO control_sup/.test(x)).length;r=await go('POST','/gestion/control-supervisor',{dni_cliente:'1',estado_gestion:'X',fotos:f});ok('foto falsa rechazada',r.s===400&&red.length===n&&q===sql.filter(x=>/INSERT INTO control_sup/.test(x)).length,JSON.stringify(f))}
for(const f of[undefined,[]]){r=await go('POST','/gestion/control-supervisor',{dni_cliente:'1',estado_gestion:'X',fotos:f});ok('control sin fotos se guarda',r.s===200)}
red.length=0;r=await go('GET','/gestion/control-supervisor');ok('al leer solo firma la ruta normal',red.length===1&&/sign\/supervisor-fotos\/12\/0\.jpg$/.test(red[0]),red.length);
const K='/ventas/leads-kommo-realzza/auditoria/leads/45';
r=await go('PUT',K,{resultado:'bien',fotos:[J,'auditoria-kommo/45/0-17.jpg']});ok('auditoría: foto nueva + suya',r.s===200&&r.j.fotos.length===2);
r=await go('PUT',K,{resultado:'bien',fotos:['auditoria-kommo/46/0-17.jpg']});ok('auditoría: foto de otro lead rechazada',r.s===400);
r=await go('PUT',K,{resultado:'bien',fotos:['../aula-virtual/a.pdf']});ok('auditoría: ruta falsa rechazada',r.s===400);
const P=e=>({subscription:{endpoint:e,keys:{p256dh:'a',auth:'b'}}});
for(const e of['https://fcm.googleapis.com/fcm/send/x','https://updates.push.services.mozilla.com/wpush/v2/x','https://web.push.apple.com/x','https://wns2-par02p.notify.windows.com/w/?token=x']){r=await go('POST','/gestion/push/suscribir',P(e));ok('aviso aceptado',r.s===200,new URL(e).hostname)}
for(const e of['https://malo.com/x','http://fcm.googleapis.com/x','https://fcm.googleapis.com.malo.com/x','https://localhost/x','https://fcm.googleapis.com:8443/x','https://u@fcm.googleapis.com/x','']){r=await go('POST','/gestion/push/suscribir',P(e));ok('aviso rechazado',r.s===400,e)}
r=await go('GET','/sheets/permisos');ok('clave ya cambiada: entra',r.s===200,r.s);
debe=true;sec.invalidarSesiones();r=await go('GET','/sheets/permisos');ok('clave inicial sin cambiar: no entra',r.s===401,r.j.message);
r=await go('POST','/sheets/auth/cambiar-password',{usuario:'sup',actual:'x',nueva:'Nueva1234'});ok('puede llegar a cambiar la clave',r.s===401&&/actual no es correcta/.test(r.j.message),r.j.message);
debe=false;sec.invalidarSesiones();r=await go('GET','/sheets/permisos');ok('tras cambiarla: entra',r.s===200);
console.log(mal?mal+' FALLARON':'TODO OK');process.exit(mal?1:0)});
