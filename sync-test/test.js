// Test de synchronisation : 1 propriétaire, 2 téléphones, 1 intrus. FAKE=1 : faux serveur ; sinon émulateurs Firebase.
const { chromium } = require('playwright'), http = require('http'), fs = require('fs'), path = require('path');
const FAKE = !!process.env.FAKE, A = path.join(__dirname, '../app/src/main/assets'), FB = process.env.FB || path.join(__dirname, 'node_modules/firebase'), P = 'demo-pdr';
const wait = ms => new Promise(r => setTimeout(r, ms)); let bad = 0;
const IMG = (c, w) => { const v = document.createElement('canvas'); v.width = w; v.height = w * .75; const g = v.getContext('2d'); g.fillStyle = c; g.fillRect(0, 0, w, w); for(let i = 0; i < 4000; i++){ g.fillStyle = `hsl(${i * 37 % 360} 80% ${i % 100}%)`; g.fillRect(i * 97 % w, i * 61 % w, w / 60, w / 60); } return v.toDataURL('image/jpeg', .85); };
const ok = (n, c, x) => { console.log((c ? 'OK    ' : 'ECHEC ') + n + (c ? '' : '  ' + JSON.stringify(x))); if(!c) bad++; };
const until = async (f, ms = 15000) => { const e = Date.now() + ms; let v; while(Date.now() < e){ v = await f(); if(v) return v; await wait(100); } return v; };
(async () => {
  const srv = http.createServer((q, s) => { const u = q.url.split('?')[0]; const f = u.startsWith('/fb/') ? (FAKE ? path.join(__dirname, 'fake.js') : path.join(FB, u.slice(4))) : path.join(A, u === '/' ? 'index.html' : u);
    fs.readFile(f, (e, d) => { s.writeHead(e ? 404 : 200, {'Content-Type': f.endsWith('.js') ? 'application/javascript' : 'text/html; charset=utf-8'}); s.end(e ? '' : d); }); }).listen(5599);
  if(!FAKE) await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${P}/accounts`, {method:'POST', headers:{Authorization:'Bearer owner','Content-Type':'application/json'}, body:JSON.stringify({localId:'OWNER_UID', email:'own@test.fr', password:'secret12'})}).then(r => r.text()).then(t => console.log('compte', t.slice(0, 80)));
  const b = await chromium.launch(), S = FAKE ? require('./fake-server.js') : null, errs = [];
  async function phone(name){
    const ctx = await b.newContext({viewport:{width:400, height:820}}), p = await ctx.newPage(); p.nm = name; p.ctx = ctx;
    p.on('pageerror', e => errs.push(name + ': ' + e.message)); if(process.env.V) p.on('console', m => console.log(name, m.text()));
    if(FAKE) await S.attach(p);
    await p.addInitScript('window.IMG = ' + IMG);
    await p.addInitScript(() => { window.PDR_EMU = {auth:'http://127.0.0.1:9099', host:'127.0.0.1', port:8085}; });
    await p.goto('http://localhost:5599/'); await wait(500); return p;
  }
  const QR = 'PDRSYNC:' + Buffer.from(JSON.stringify({k:'fake-key', p:P, a:'1:1:android:1'})).toString('base64');
  const item = (p, n) => p.evaluate(n => { const i = S.items.find(i => i.name === n); return i ? {q:i.qty, c:i.checked, id:i.id, l:S.lists.find(l => l.id === i.listId).name, cat:i.cat, note:i.note} : null; }, n);
  const state = p => p.evaluate(() => Sync._t.state);
  const setQ = (p, n, fn) => p.evaluate(([n, fn]) => { const i = S.items.find(i => i.name === n); ACT.openList({dataset:{id:i.listId}}); openEditor(i, false); S.edit.qty = eval(fn)(S.edit.qty); fillEditor(); const r = saveItem(); const b = document.querySelector('.dialog [data-r="1"]'); if(b){ document.querySelector('.dialog input').value = window.MAC || ''; b.click(); } return r; }, [n, fn]);
  const offline = (p, v) => FAKE ? S.offline(p, v) : p.ctx.setOffline(v);

  // ---- propriétaire
  const own = await phone('proprio');
  await own.evaluate(async () => { const l = S.lists[0]; l.cats = ['CNC']; await put('lists', l); for(let k = 0; k < 900; k++){ const o = {id:'i' + k, listId:l.id, name:'P' + String(k).padStart(4, '0'), note:'', cat:k % 2 ? 'CNC' : '', qty:k % 10 === 0 ? 0 : 10, star:k === 1, checked:k % 10 === 0, pos:k, created:1}; if(k < 12){ o.thumb = IMG('red', 240 - k); o.hasPhoto = true; await put('photos', {id:o.id, data:IMG('blue', 1280)}); } S.items.push(o); await put('items', o); } });
  const login = async pw => { await own.evaluate(q => onScan(q, null), QR); await own.click('.sheet .opt >> text=propriétaire'); await own.fill('.dialog input[type=email]', 'own@test.fr'); await own.fill('.dialog input[type=password]', pw); await own.click('.dialog [data-r="1"]'); };
  await login('mauvais'); await wait(1500); ok('mauvais mot de passe refusé', await own.evaluate(() => /incorrect/.test(document.body.innerText)), await own.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.innerText)));
  await login('secret12'); await own.click('.dialog [data-r="1"] >> text=partager', {timeout:15000});
  ok('envoi des 900 pièces', await until(async () => await state(own) === 'Synchronisé', 60000), await state(own));

  // ---- téléphones
  async function join(p, name, accept){
    await p.evaluate(q => onScan(q, null), QR); await p.click('.sheet .opt >> text=Rejoindre');
    await p.fill('.dialog input[type=text]', name); await p.click('.dialog [data-r="1"]');
    ok(name + ' en attente', await until(async () => /attente/.test(await state(p))), await state(p));
    if(!accept) return;
    await own.click('.dialog [data-r="1"] >> text=Accepter', {timeout:15000});
    ok(name + ' reçoit tout', await until(async () => await p.evaluate(() => S.items.length === 900 && S.lists.length === 3) && await state(p) === 'Synchronisé', 60000), [await p.evaluate(() => S.items.length), await state(p)]);
  }
  const A1 = await phone('ahmed'), A2 = await phone('sara'), X = await phone('intrus');
  await join(A1, 'Ahmed', true); await join(A2, 'Sara', true); await join(X, 'Intrus', false); await own.click('.dialog [data-r="0"]');
  ok('intrus ne reçoit rien', await X.evaluate(() => S.items.length) === 0);
  ok('favoris restent personnels', await own.evaluate(() => S.items.find(i => i.name === 'P0001').star) && !await A1.evaluate(() => S.items.find(i => i.name === 'P0001').star));

  // ---- mouvements
  await A1.evaluate(() => { window.MAC = 'CNC 1'; }); await setQ(A1, 'P0005', 'q=>q-2'); await A1.evaluate(() => { window.MAC = ''; }); ok('−2 chez Ahmed vu partout', await until(async () => (await item(own, 'P0005')).q === 8 && (await item(A2, 'P0005')).q === 8), [await item(own, 'P0005'), await item(A2, 'P0005')]);
  await offline(A1, true); await offline(A2, true); await wait(300);
  await setQ(A1, 'P0006', 'q=>q-2'); await setQ(A2, 'P0006', 'q=>q-3'); await setQ(A1, 'P0007', 'q=>q-6'); await setQ(A2, 'P0007', 'q=>q-4'); await setQ(own, 'P0006', 'q=>q+5');
  await wait(800); ok('hors ligne : chacun voit sa quantité', (await item(A1, 'P0006')).q === 8 && (await item(A2, 'P0006')).q === 7);
  await offline(A1, false); await offline(A2, false);
  const all = async (n, f) => { for(const p of [own, A1, A2]) if(!f(await item(p, n))) return false; return true; };
  const dump = async n => [await item(own, n), await item(A1, n), await item(A2, n)];
  ok('10 −2 −3 +5 = 10 partout', await until(() => all('P0006', i => i.q === 10), 45000), await dump('P0006'));
  ok('10 −6 −4 = 0 et barré partout', await until(() => all('P0007', i => i.q === 0 && i.c), 45000), await dump('P0007'));
  // édition ouverte pendant un mouvement
  await A1.evaluate(() => { const i = S.items.find(i => i.name === 'P0008'); ACT.openList({dataset:{id:i.listId}}); openEditor(i, false); });
  await setQ(A2, 'P0008', 'q=>q-1'); await until(async () => (await item(A1, 'P0008')).q === 9); await A1.evaluate(() => { S.edit.qty -= 1; const r = saveItem(); document.querySelector('.dialog [data-r="1"]').click(); return r; });
  ok('fiche ouverte : 10 −1 −1 = 8', await until(() => all('P0008', i => i.q === 8)), await dump('P0008'));
  // barre rouge, création, nouvelle catégorie, copie
  await A1.evaluate(() => toggleCheck(S.items.find(i => i.name === 'P0011').id)); ok('barre rouge partagée', await until(() => all('P0011', i => i.c)), await dump('P0011'));
  await A1.evaluate(async () => { ACT.openList({dataset:{id:S.lists[0].id}}); openEditor({id:uid(), listId:S.curList, name:'NEUF-1', note:'n', cat:'Nouvelle', qty:4, star:false, checked:false, created:Date.now()}, true); await saveItem(); });
  ok('nouvelle pièce + catégorie', await until(async () => await all('NEUF-1', i => i && i.q === 4 && i.cat === 'Nouvelle') && await own.evaluate(() => S.lists[0].cats.includes('Nouvelle'))), [await dump('NEUF-1'), await own.evaluate(() => S.lists[0].cats)]);
  await A2.evaluate(() => copyItem(S.items.find(i => i.name === 'P0012').id)); await A2.click('.sheet .opt >> nth=0');
  ok('copie vers une autre liste', await until(() => own.evaluate(() => S.items.filter(i => i.name === 'P0012').length === 2)));
  ok('historique avec nom et mouvement', await until(() => own.evaluate(() => S.log.some(e => e.who === 'Ahmed' && e.d === -2 && e.name === 'P0005' && e.m === 'CNC 1'))), await own.evaluate(() => S.log.slice(-5)));

  // ---- machine et semaine
  await own.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); const i = S.items.find(i => i.name === 'P0019'); openEditor(i, false); S.edit.qty = 7; saveItem(); }); await own.click('.dialog [data-r="0"]');
  ok('Annuler la machine : quantité inchangée', (await item(own, 'P0019')).q === 10 && await own.evaluate(() => S.stack[S.stack.length-1] === 'item')); await own.evaluate(() => goBack());
  await own.evaluate(() => { const i = S.items.find(i => i.name === 'P0019'); openEditor(i, false); S.edit.qty = 12; return saveItem(); }); ok('entrée : pas de question', await own.evaluate(() => !document.querySelector('.dialog')) && (await item(own, 'P0019')).q === 12);
  const hist = p => p.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); ACT.toggleHist(); const o = $('itemsBox').innerText; ACT.histTab({dataset:{k:'in'}}); const i = $('itemsBox').innerText; ACT.histWeek({dataset:{d:-1}}); const w = $('itemsBox').innerText; S.histTab = 'out'; ACT.toggleHist(); return [o, i, w]; });
  { const [o, i, w] = await hist(own); ok('semaine : sorties', /P0005[\s\S]*−2 · CNC 1/.test(o) && /P0006\s*−5/.test(o) && !/P0019/.test(o), o); ok('semaine : entrées', /P0019\s*\+2/.test(i) && /P0006\s*\+5/.test(i) && /NEUF-1\s*\+4/.test(i), i); ok('semaine précédente vide', /Aucune entrée/.test(w), w); }
  // ---- photos
  ok('photos envoyées', await until(() => own.evaluate(() => Sync._t.state === 'Synchronisé'), 60000), await state(own));
  const th = (p, id) => p.evaluate(id => (S.items.find(i => i.id === id) || {}).thumb, id), same = async id => { const t = await th(own, id); return !!t && await th(A1, id) === t && await th(A2, id) === t; };
  ok('petites photos partout', await until(async () => { for(let k = 0; k < 12; k++) if(!await same('i' + k)) return false; return true; }, 45000));
  ok('grande photo pas encore téléchargée', !await A1.evaluate(() => getOne('photos', 'i3')));
  await A1.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); openEditor(S.items.find(i => i.id === 'i3'), false); }); await A1.click('#ePhoto');
  const w1 = await until(() => A1.evaluate(() => { const i = document.querySelector('.viewer img'); return i && i.naturalWidth; })); ok('grande photo à la demande (1024 px)', w1 === 1024, w1); await A1.evaluate(() => { goBack(); goBack(); });
  const nid = await A1.evaluate(async () => { ACT.openList({dataset:{id:S.lists[0].id}}); openEditor({id:uid(), listId:S.curList, name:'PHOTO-A', note:'', cat:'', qty:1, star:false, checked:false, created:Date.now()}, true); const id = S.edit.id; S.editPhoto = {data:IMG('green', 1280), thumb:IMG('green', 200)}; await saveItem(); return id; });
  ok('photo d\'une pièce créée par Ahmed', await until(() => same(nid), 30000));
  await own.evaluate(async () => { const i = S.items.find(i => i.id === 'i4'); openEditor(i, false); S.editPhoto = {data:IMG('pink', 1000), thumb:IMG('pink', 210)}; await saveItem(); const j = S.items.find(i => i.id === 'i5'); openEditor(j, false); S.editPhoto = null; await saveItem(); });
  ok('photo remplacée et photo supprimée', await until(async () => await same('i4') && !await th(A1, 'i5') && !await th(A2, 'i5'), 30000));

  // ---- étiquettes imprimées
  await A1.evaluate(() => setLab(S.items.filter(i => i.name === 'P0021' || i.name === 'P0022'), true)); ok('étiquette verte partagée', await until(() => own.evaluate(() => isLab(S.items.find(i => i.name === 'P0021')) && isLab(S.items.find(i => i.name === 'P0022')))));
  await own.evaluate(async () => { const i = S.items.find(i => i.name === 'P0022'); i.name = 'P0022B'; await put('items', i); }); ok('renommée : redevient blanche partout', await until(() => A2.evaluate(() => { const i = S.items.find(i => i.name === 'P0022B'); return i && !isLab(i); })));

  // ---- droits (écran)
  await A1.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); const i = S.items.find(i => i.name === 'P0013'); openEditor(i, false); }); await wait(200);
  ok('écran : nom verrouillé, pas de Supprimer', await A1.evaluate(() => $('eName').readOnly && getComputedStyle($('eDelete')).display === 'none'));
  await A1.click('[data-act=pickCat]'); ok('écran : catégorie réservée', await A1.evaluate(() => !document.querySelector('.sheet') && /Réservé/.test(document.body.innerText))); await A1.evaluate(() => goBack());
  // ---- droits (serveur) : contourner l'écran
  const raw = (p, f) => p.evaluate(async f => { const fs = firebase.firestore(), FV = firebase.firestore.FieldValue, by = firebase.auth().currentUser.uid, st = {u:FV.serverTimestamp(), by}; try{ await Promise.race([eval(f)(fs, st, FV), new Promise((r, j) => setTimeout(() => j({code:'timeout'}), 8000))]); return 'accepté'; }catch(e){ return e.code; } }, f);
  const D = 'permission-denied', deny = async (n, p, f) => { const r = await raw(p, f); ok('serveur refuse : ' + n, r === D, r); };
  await deny('supprimer (membre)', A1, '(d,s)=>d.doc("items/i13").update({deleted:true,...s})'); await deny('effacer le document (membre)', A1, '(d)=>d.doc("items/i13").delete()');
  await deny('renommer (membre)', A1, '(d,s)=>d.doc("items/i13").update({name:"x",...s})'); await deny('changer de liste (membre)', A1, '(d,s)=>d.doc("items/i13").update({listId:"x",...s})');
  await deny('supprimer une liste (membre)', A1, '(d,s)=>d.collection("lists").limit(1).get().then(q=>q.docs[0].ref.update({deleted:true,...s}))'); await deny('enlever une catégorie (membre)', A1, '(d,s)=>d.collection("lists").get().then(q=>q.docs.find(x=>x.data().cats.length).ref.update({cats:[],...s}))');
  await deny('se faire passer pour Sara dans l\'historique', A1, '(d,s,F)=>d.collection("log").add({t:F.serverTimestamp(),by:s.by,who:"Sara",name:"x",action:"x",listId:"",itemId:"",qty:1,d:1})');
  await deny('lire la liste des téléphones (membre)', A1, '(d)=>d.collection("members").get({source:"server"})');
  await deny('lire (intrus)', X, '(d)=>d.collection("items").limit(1).get({source:"server"})'); await deny('écrire (intrus)', X, '(d,s)=>d.doc("items/i13").update({qty:1,...s})'); await deny('s\'accepter soi-même (intrus)', X, '(d,s)=>d.doc("members/"+s.by).update({ok:true})');
  await deny('photo sur la pièce d\'un autre', A1, '(d,s)=>d.doc("thumbs/i20").set({t:"data:image/png;base64,AA",...s})'); await deny('changer une photo (membre)', A1, '(d,s)=>d.doc("thumbs/i3").set({t:"data:image/png;base64,AA",...s})');
  await deny('se dire créateur à la place d\'un autre', A1, '(d,s)=>d.doc("items/zz").set({listId:"x",name:"x",note:"",cat:"",qty:1,checked:false,pos:1,created:1,deleted:false,own:"autre",...s})');
  await raw(own, '(d,s,F)=>{const b=d.batch();b.set(d.doc("log/unique1"),{t:F.serverTimestamp(),by:s.by,who:"",name:"x",action:"x",listId:"",itemId:"",qty:1,d:1});b.update(d.doc("items/i18"),{qty:F.increment(-1),...s});return b.commit()}');
  await deny('le même envoi deux fois', own, '(d,s,F)=>{const b=d.batch();b.set(d.doc("log/unique1"),{t:F.serverTimestamp(),by:s.by,who:"",name:"x",action:"x",listId:"",itemId:"",qty:1,d:1});b.update(d.doc("items/i18"),{qty:F.increment(-1),...s});return b.commit()}');
  ok('un seul mouvement compté', await until(() => all('P0018', i => i.q === 9)), await dump('P0018'));
  // modification interdite faite localement : revient à la version du serveur
  await A1.evaluate(async () => { const i = S.items.find(i => i.name === 'P0013'); i.note = 'pirate'; await put('items', i); });
  ok('modification interdite annulée', await until(async () => (await wait(600), (await item(A1, 'P0013')).note === '')), await item(A1, 'P0013')); ok('… et jamais partagée', (await item(own, 'P0013')).note === '');

  // ---- propriétaire : renommer, déplacer, supprimer
  await own.evaluate(async () => { const i = S.items.find(i => i.name === 'P0014'); i.name = 'RENOMME'; i.cat = 'CNC'; await put('items', i); const d = S.items.find(i => i.name === 'P0015'); await del('items', d.id); S.items = S.items.filter(x => x !== d); });
  ok('renommer et supprimer (propriétaire)', await until(async () => await all('RENOMME', i => i) && await all('P0015', i => !i)), [await dump('RENOMME'), await dump('P0015')]);
  // ---- fermer / rouvrir hors ligne avec des modifications en attente
  await offline(A1, true); await setQ(A1, 'P0016', 'q=>q-4'); await setQ(own, 'P0016', 'q=>q-1'); await wait(1200);
  if(FAKE) await offline(A1, false), await A1.reload(); else { await A1.ctx.setOffline(false); await A1.reload(); }
  ok('rouvrir l\'application : 10 −4 −1 = 5', await until(() => all('P0016', i => i && i.q === 5), 45000), await dump('P0016'));
  ok('toujours synchronisé après réouverture', await until(async () => await state(A1) === 'Synchronisé'), await state(A1));
  // ---- retirer un téléphone
  await own.evaluate(() => Sync._t.setOk(Sync._t.members.find(m => m.name === 'Sara'), false)); await wait(500); await setQ(own, 'P0017', 'q=>q-1');
  await until(async () => (await item(A1, 'P0017')).q === 9); await deny('lire après retrait (Sara)', A2, '(d)=>d.collection("items").limit(1).get({source:"server"})');
  if(FAKE) ok('Sara voit que son accès est retiré', await until(async () => /retiré/.test(await state(A2))), await state(A2));
  await A2.reload(); ok('Sara : accès retiré après réouverture', await until(async () => /retiré/.test(await state(A2)), 20000), await state(A2));
  const cmp = p => p.evaluate(() => JSON.stringify(S.items.map(i => [i.id, i.name, i.qty, i.checked, i.cat, i.listId]).sort())); ok('copies identiques à la fin', await cmp(own) === await cmp(A1));
  ok('aucune erreur JavaScript', !errs.length, errs);
  if(process.env.SHOT){ await A1.evaluate(() => { ACT.tabLists(); }); await A1.screenshot({path:process.env.SHOT + '1.png'}); await own.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); ACT.toggleHist(); }); await wait(200); await own.screenshot({path:process.env.SHOT + '2.png'}); await own.evaluate(() => { ACT.tabSettings(); Sync.menu(); }); await wait(200); await own.screenshot({path:process.env.SHOT + '3.png'}); await A1.evaluate(() => { ACT.openList({dataset:{id:S.lists[0].id}}); ACT.listMenu(); }); await wait(200); await A1.screenshot({path:process.env.SHOT + '4.png'}); }
  console.log(bad ? `\n${bad} ECHEC(S)` : '\nTOUT EST OK'); await b.close(); srv.close(); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
