// Parte 4 (servidor) con una BD falsa: nada sale a la red ni a producción.
const R=require('path').join(__dirname,'..')+'/';const M=require('module');
process.env.JWT_SECRET='prueba';process.env.DATABASE_URL='postgres://falsa';process.env.SUPABASE_URL='https://falsa.test';process.env.SUPABASE_SERVICE_ROLE_KEY='x';process.env.PUSH_SCHEDULER='off';
const sql=[];let usuario=null;let derivActual={id:5,dni_cliente:'12345678',sede:'Lambayeque',asesor_lambayeque:'ANA X',asesor_ferrenafe:''};
const ADMIN={id:1,usuario:'sup',nombre:'SUP X',rol:'admin',sede:'todas',activo:true,debe_cambiar_password:false,password_hash:'x',password_cambiada_en:null};
class Pool{on(){}async connect(){return{query:this.query.bind(this),release(){}}}async query(q,p){sql.push({q,p});
 if(/FROM usuarios WHERE lower\(usuario\)/.test(q))return{rows:[usuario||ADMIN]};
 if(/FROM push_config/.test(q))return{rows:[]};
 if(/FROM pizarra_metas WHERE/.test(q))return{rows:[]};
 if(/FROM gestion_call_sedes/.test(q)&&/SELECT id/.test(q))return{rows:[
   {id:1,marca:'01/12/2026 10:00:00',asesor:'ANA X',sede:'Ferreñafe',dni_cliente:'11111111',motivo_interes:'CONSULTARÁ - AGENDAR PARA RESPUESTA (INTERNO)',fecha_agendamiento:'20/12/2026',celular_gestionado:'999'},
   {id:2,marca:'02/12/2026 10:00:00',asesor:'BETO Y',sede:'Ferreñafe',dni_cliente:'11111111',resultado_gestion:'NO INTERESADO',celular_gestionado:'988'},
   {id:3,marca:'02/12/2026 11:00:00',asesor:'BETO Y',sede:'Ferreñafe',dni_cliente:'22222222',celular_gestionado:'977'}]};
 if(/WITH d AS \(DELETE FROM gestion_sedes_deriv/.test(q))return{rows:[{n:p[0]==='5'?1:0}]};
 if(/FROM gestion_sedes_deriv WHERE id/.test(q))return{rows:derivActual?[derivActual]:[]};
 if(/FROM cap_asesores/.test(q))return{rows:[]};
 if(/FROM permisos/.test(q))return{rows:[]};
 return{rows:[{id:7,n:1}],rowCount:1}}}
const L=M._load;M._load=function(n,...a){if(n==='pg')return{Pool,Client:Pool};if(n==='dotenv')return{config(){}};return L.call(this,n,...a)};
const rq=M.createRequire(R+'server.js');
const f0=global.fetch;global.fetch=async(u,o)=>{if(String(u).startsWith('http://localhost'))return f0(u,o);return{ok:true,json:async()=>({}),text:async()=>''}};
const sec=rq('./services/_security');const app=rq('express')();for(const s of['sheets','ventas','gestion'])app.use('/'+s,rq('./services/'+s));
const s=app.listen(0,async()=>{const b='http://localhost:'+s.address().port;let mal=0;
const ok=(n,c,x='')=>{if(!c)mal++;console.log(c?'OK  ':'MAL ',n,x)};
const t=sec.firmarToken({usuario:'sup',rol:'admin'});
const go=async(m,u,body,tok=t)=>{const r=await fetch(b+u,{method:m,headers:{'Content-Type':'application/json',...(tok?{Authorization:'Bearer '+tok}:{})},body:body===undefined?undefined:JSON.stringify(body)});return{s:r.status,j:await r.json().catch(()=>null)}};
const ult=re=>sql.filter(x=>re.test(x.q)).pop();let r;
// ── Pizarra ──
r=await go('GET','/gestion/pizarra?sede=lambayeque&fecha=2026-12-20');ok('pizarra: día sin llenar → data null',r.s===200&&r.j.data===null&&r.j.actualizado_en===null,JSON.stringify(r.j));
r=await go('GET','/gestion/pizarra?sede=Lamba yeque&fecha=2026-12-20');ok('pizarra: sede inválida',r.s===400,r.s);
r=await go('GET','/gestion/pizarra?sede=lambayeque&fecha=20/12/2026');ok('pizarra: fecha inválida',r.s===400,r.s);
r=await go('PUT','/gestion/pizarra',{sede:'lambayeque',fecha:'2026-12-20',data:{cabecera:{meta:5},vals:{}}});
const ins=ult(/INSERT INTO pizarra_metas/);ok('pizarra: guarda con upsert y quién',r.s===200&&ins&&/ON CONFLICT/.test(ins.q)&&ins.p[3]==='sup',r.s);
r=await go('PUT','/gestion/pizarra',{sede:'lambayeque',fecha:'2026-12-20'});ok('pizarra: sin data rechazada',r.s===400,r.s);
// ── Snapshot de cartera ──
const F=[{sede:'Motupe',asignados:10,vendidos:2,monto:500}];
r=await go('POST','/ventas/cartera-mensual/snapshot',{anio:2026,mes:12,filas:F});ok('snapshot: mes en curso no se congela',r.s===409,r.s);
r=await go('POST','/ventas/cartera-mensual/snapshot',{anio:2026,mes:11,filas:[{sede:'Motupe',asignados:10,vendidos:0,monto:0}]});ok('snapshot: mes sin ventas no se congela',r.s===409,r.s);
r=await go('POST','/ventas/cartera-mensual/snapshot',{anio:2026,mes:11,filas:F});ok('snapshot: noviembre con ventas (hoy ≥ 6-dic) sí',r.s===200,r.s);
// ── Derivaciones ──
r=await go('POST','/sheets/gestion-sedes-deriv',{sede:'Lambayeque',asesor:'ANA X',dni_cliente:'123'});ok('deriv: DNI corto rechazado',r.s===400,r.s);
r=await go('POST','/sheets/gestion-sedes-deriv',{sede:'Lambayeque',asesor:'ANA X',dni_cliente:'12.345.678'});ok('deriv: DNI con puntos aceptado',r.s===200,r.s);
derivActual={id:5,dni_cliente:'123',sede:'Lambayeque',asesor_lambayeque:'ANA X',asesor_ferrenafe:''};
r=await go('PUT','/sheets/gestion-sedes-deriv/5',{dni_cliente:'123',comentario_derivacion:'hola'});ok('deriv: editar sin cambiar un DNI antiguo corto se permite',r.s===200,r.s);
r=await go('PUT','/sheets/gestion-sedes-deriv/5',{dni_cliente:'999'});ok('deriv: cambiar a DNI inválido rechazado',r.s===400,r.s);
r=await go('PUT','/sheets/gestion-sedes-deriv/5',{sede:'Ferreñafe',asesor:'BETO Y'});const up=ult(/UPDATE gestion_sedes_deriv/);
ok('deriv: cambio de sede mueve el asesor a su columna',r.s===200&&up&&/asesor_ferrenafe/.test(up.q)&&up.p.includes('BETO Y'),up&&up.q.slice(0,160));
derivActual=null;r=await go('PUT','/sheets/gestion-sedes-deriv/9',{comentario_derivacion:'x'});ok('deriv: id inexistente → 404',r.s===404,r.s);
r=await go('DELETE','/sheets/gestion-sedes-deriv/8');ok('deriv: borrar inexistente → 404',r.s===404,r.s);
r=await go('DELETE','/sheets/gestion-sedes-deriv/5');const del=ult(/DELETE FROM gestion_sedes_deriv/);ok('deriv: borrar anota el hash en borradas',r.s===200&&del&&/gestion_sedes_deriv_borradas/.test(del.q),r.s);
// ── Agendamientos compartidos (/call-sedes) para un vendedor ──
usuario={id:2,usuario:'ven',nombre:'ANA X',vendedor:'ANA X',rol:'vendedor',sede:'ferrenafe',activo:true,debe_cambiar_password:false,password_hash:'x',password_cambiada_en:null,modulos:['agendamientos-sedes']};
sec.invalidarSesiones&&sec.invalidarSesiones();
const tv=sec.firmarToken({usuario:'ven',rol:'vendedor'});
r=await go('GET','/gestion/call-sedes',undefined,tv);
const filas=Array.isArray(r.j)?r.j:[];const propia=filas.find(f=>f.id===1),comp=filas.find(f=>f.asesor===''&&f.dni_cliente==='11111111'),ajena=filas.find(f=>f.dni_cliente==='22222222');
ok('vendedor: ve su fila completa',r.s===200&&propia&&propia.asesor==='ANA X'&&propia.celular_gestionado==='999',JSON.stringify(propia));
ok('vendedor: la del mismo DNI de otro asesor llega recortada',comp&&comp.asesor===''&&comp.celular_gestionado===''&&comp.dni_cliente==='11111111'&&comp.resultado_gestion==='NO INTERESADO',JSON.stringify(comp));
ok('vendedor: no ve la de un DNI ajeno',!ajena,JSON.stringify(ajena));
usuario={...usuario,modulos:['gestion-call-sedes']};sec.invalidarSesiones&&sec.invalidarSesiones();
r=await go('GET','/gestion/call-sedes',undefined,tv);const f2=Array.isArray(r.j)?r.j:[];
ok('vendedor sin agendamientos: solo lo suyo',r.s===200&&f2.length&&f2.every(f=>f.asesor==='ANA X'||f.id===1),JSON.stringify(f2.map(f=>f.id)));
usuario={...usuario,modulos:['pizarra-metas']};sec.invalidarSesiones&&sec.invalidarSesiones();
r=await go('PUT','/gestion/pizarra',{sede:'ferrenafe',fecha:'2026-12-20',data:{}},tv);ok('pizarra: un vendedor no puede escribir',r.s===403,r.s);
console.log(mal?mal+' FALLARON':'TODO OK');process.exit(mal?1:0)});
