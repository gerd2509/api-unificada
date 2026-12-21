const R=require('path').join(__dirname,'..')+'/';const M=require('module');
process.env.JWT_SECRET='prueba';process.env.DATABASE_URL='postgres://falsa';process.env.PUSH_SCHEDULER='off';
const qs=[];const base={sede:'SEDE RELENOR X',vendedor:'V',monto_consolidado:5};
class Pool{on(){}async connect(){return{query:this.query.bind(this),release(){}}}async query(q,p){q=q.text||q;
 if(/FROM usuarios WHERE lower\(usuario\)/.test(q))return{rows:[{id:1,activo:true,debe_cambiar_password:false,password_cambiada_en:null,usuario:'u',rol:'admin',sede:'todas',modulos:null}]};
 if(/SELECT DISTINCT p.codigo_cv FROM per p/.test(q)&&/= ANY\(\$1\)/.test(q)){qs.push([q,p]);return{rows:[{codigo_cv:'B'}]}}
 if(/FROM ventas (v|WHERE)/.test(q)&&/codigo_cv/.test(q)&&/SELECT/.test(q)){qs.push([q,p]);return{rows:[{codigo_cv:'A',...base},{codigo_cv:'B',...base}]}}
 return{rows:[],rowCount:0}}}
const L=M._load;M._load=function(n,...a){if(n==='pg')return{Pool,Client:Pool};if(n==='dotenv')return{config(){}};return L.call(this,n,...a)};
const rq=M.createRequire(R+'server.js');const sec=rq('./services/_security');const app=rq('express')();app.use('/ventas',rq('./services/ventas'));
const s=app.listen(0,async()=>{const go=async u=>{qs.length=0;const r=await fetch('http://localhost:'+s.address().port+'/ventas'+u,{headers:{Authorization:'Bearer '+sec.firmarToken({usuario:'u',rol:'admin'})}});return[r.status,await r.json()]};let mal=0;const ok=(n,c,x='')=>{if(!c)mal++;console.log(c?'OK ':'MAL',n,c?'':x)};
 let r=await go('/ventas?anio=2027&campos=lite&refact=1');ok('año solo trae CV o AF',qs.some(q=>/\(anio_cv = \$1 OR anio_af = \$1\)/.test(q[0])),JSON.stringify(qs));ok('marca la refacturación',r[0]===200&&r[1].map(x=>x.es_refacturacion).join()==='false,true',JSON.stringify(r));
 const sql=qs.find(q=>/ANY\(\$1\)/.test(q[0]));
 for(const u of['/ventas?vendedor=V','/ventas-realzza?vendedor=V','/ventas-realzza/por-cc?cc=CC1']){r=await go(u);ok(u,r[0]===200&&r[1][1]?.es_refacturacion===true,JSON.stringify(r).slice(0,200))}
 r=await go('/ventas?anio=2027&mes=1');ok('sin refact no marca',r[1][0]&&!('es_refacturacion'in r[1][0]),JSON.stringify(r));
 console.log('---SQL---\n'+sql[0]);console.log(mal?mal+' FALLARON':'TODO OK');process.exit(mal?1:0)});
