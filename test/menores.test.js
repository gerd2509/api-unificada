const R=require('path').join(__dirname,'..')+'/';const M=require('module');
process.env.JWT_SECRET='prueba';process.env.DATABASE_URL='postgres://falsa';process.env.PUSH_SCHEDULER='off';
let U={},marca=null,sedeCambio='REALZZA CHICLAYO';const ins=[];
class Pool{on(){}async connect(){return{query:this.query.bind(this),release(){}}}async query(q,p){
 if(/SELECT sede, rol, modulos FROM usuarios/.test(q))return{rows:marca?[marca]:[]};
 if(/FROM usuarios WHERE lower\(usuario\)/.test(q))return{rows:[{id:1,activo:true,debe_cambiar_password:false,password_cambiada_en:null,...U}]};
 if(/SELECT sede, asesor FROM horario_cambios/.test(q))return{rows:p[0][0]==='7'?[{sede:sedeCambio,asesor:'A B'}]:[]};
 if(/INSERT INTO bonos_manuales/.test(q))ins.push(p);
 return{rows:[{id:7}],rowCount:1}}}
const L=M._load;M._load=function(n,...a){if(n==='pg')return{Pool,Client:Pool};if(n==='dotenv')return{config(){}};return L.call(this,n,...a)};
const rq=M.createRequire(R+'server.js');const sec=rq('./services/_security');const app=rq('express')();for(const s of['sheets','gestion'])app.use('/'+s,rq('./services/'+s));
const s=app.listen(0,async()=>{const b='http://localhost:'+s.address().port;let mal=0;
const ok=(n,c,x='')=>{if(!c)mal++;console.log(c?'OK  ':'MAL ',n,x)};
const go=async(m,u,body,pub)=>{sec.invalidarSesiones();const r=await fetch(b+u,{method:m,headers:{'Content-Type':'application/json',...(pub?{}:{Authorization:'Bearer '+sec.firmarToken({usuario:U.usuario,rol:U.rol})})},body:body?JSON.stringify(body):undefined});return{s:r.status,j:await r.json().catch(()=>null)}};
const mk=async x=>{marca=x;return JSON.stringify((await go('GET','/sheets/auth/marca?usuario=x',null,true)).j)};
let r;ok('marca: admin = no existe',await mk({sede:'todas',rol:'admin',modulos:['a']})==='null'&&await mk(null)==='null');
r=await mk({sede:'realzzapiura',rol:'vendedor',modulos:['a']});ok('marca: vendedor solo sede',r==='{"sede":"realzzapiura"}',r);
r=await mk({sede:'todas',rol:'gerente',modulos:['cierre']});ok('marca: jefe general completo',/"rol":"gerente"/.test(r)&&/cierre/.test(r),r);
const H={sede:'REALZZA CHICLAYO',anio:2026,mes:12,slots:[],rotacion:[]},C={sede:'REALZZA CHICLAYO',asesor:'A B',fecha:'2026-12-30',tipo:'X'},B={asesor:'A',canal:'CALL',anio:2026,mes:12,tipo:'T',monto:5,creado_por:'FALSO'};
const casos=[['admin',{rol:'admin',sede:'todas',modulos:null},200,200],['jefe general',{rol:'gerente',sede:'todas',modulos:['horarios','pago-bonos']},200,200],
['jefe Chiclayo',{rol:'gerente',sede:'realzzachiclayo',modulos:['horarios','pago-bonos']},200,403],['jefe Piura',{rol:'gerente',sede:'realzzapiura',modulos:['horarios','pago-bonos']},403,403],
['jefe sin módulos',{rol:'gerente',sede:'todas',modulos:['cierre']},403,403],['vendedor',{rol:'vendedor',sede:'realzzachiclayo',vendedor:'Z Z',modulos:['mi-panel']},403,403]];
for(const[n,u,h,bo]of casos){U={usuario:'u',nombre:'NOMBRE REAL',...u};
 r=await go('PUT','/sheets/horarios/reglas',H);ok(n+' horario PUT',r.s===h,r.s);r=await go('POST','/sheets/horarios/cambios',C);ok(n+' cambio POST',r.s===h,r.s);
 r=await go('DELETE','/sheets/horarios/cambios/7');ok(n+' cambio DELETE',r.s===h,r.s);r=await go('POST','/gestion/bonos-manuales',B);ok(n+' bono POST',r.s===bo,r.s)}
ok('bono: creador sale de la sesión',ins.length===2&&ins.every(p=>p[7]==='NOMBRE REAL'));
console.log(mal?mal+' FALLARON':'TODO OK');process.exit(mal?1:0)});
