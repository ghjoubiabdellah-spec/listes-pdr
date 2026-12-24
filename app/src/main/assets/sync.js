"use strict";
/* ---------- synchronisation entre téléphones (Firebase Firestore) ----------
   Chaque téléphone garde sa copie locale. « shadow » = dernière version connue comme partagée :
   la différence entre la copie locale et shadow est ce qui reste à envoyer.
   Les quantités sont envoyées comme des différences (+2, −3) pour ne perdre aucun mouvement. */
const Sync = (() => {
  const LS = k => { try{ return localStorage.getItem("sync_" + k); }catch(e){ return null; } };
  const LSet = (k, v) => { try{ v == null ? localStorage.removeItem("sync_" + k) : localStorage.setItem("sync_" + k, v); }catch(e){} };
  const cfg = (() => { try{ return JSON.parse(LS("cfg") || "null"); }catch(e){ return null; } })();
  let role = LS("role"), state = "off", err = "", auth, fs, uid = null, hold = 0, timer = null, sdb, pending = 0, online = false, drawTimer = null;
  let subs = [], members = [], known = null, live = false;
  const shadow = new Map(), logs = [];
  const FV = () => firebase.firestore.FieldValue;
  const num = v => typeof v === "number" && isFinite(v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const norm = {
    items: o => ({listId:o.listId, name:String(o.name || ""), note:String(o.note || ""), cat:o.cat || "", qty:(o.qty == null || o.qty === "" || isNaN(+o.qty)) ? null : +o.qty,
      checked:!!o.checked, pos:num(o.pos) ? o.pos : null, created:num(o.created) ? o.created : null}),
    lists: o => ({name:String(o.name || ""), color:o.color || "", order:num(o.order) ? o.order : 0, cats:[...(o.cats || [])]})
  };
  const locked = () => role === "member" && live;

  /* ---------- petite base locale pour shadow ---------- */
  function openS(){
    return new Promise((res, rej) => {
      const r = indexedDB.open("pdr-sync", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("shadow", {keyPath:"k"});
      r.onsuccess = () => { sdb = r.result; res(); }; r.onerror = () => rej(r.error);
    });
  }
  const sTx = (mode, fn) => new Promise((res, rej) => { const t = sdb.transaction("shadow", mode); const o = fn(t.objectStore("shadow")); t.oncomplete = () => res(o && o.result); t.onerror = () => rej(t.error); });
  const saveShadow = keys => sTx("readwrite", s => { keys.forEach(k => shadow.has(k) ? s.put({k, ...shadow.get(k)}) : s.delete(k)); });

  /* ---------- affichage ---------- */
  function text(){
    if(state === "off") return "";
    if(state === "error") return err;
    if(state === "wait") return "En attente d'acceptation par le propriétaire";
    if(state === "start") return "Connexion…";
    if(!online) return "Hors ligne" + (pending ? " — modifications en attente" : "");
    return pending ? "Envoi…" : "Synchronisé";
  }
  function paint(){
    const t = text(), l = $("syncLine"), s = $("syncTxt");
    if(l){ l.textContent = t; l.style.color = state === "error" ? "var(--danger)" : online && !pending && state === "on" ? "#5fc77e" : ""; }
    if(s) s.textContent = state === "off" ? "Partager les listes entre plusieurs téléphones" : (role === "owner" ? "Propriétaire — " : (LS("name") || "") + " — ") + t;
    document.body.classList.toggle("member", locked());
    SW = locked() ? 90 : 270;
  }
  function set(st, e){ state = st; err = e || ""; paint(); }
  function redraw(){
    clearTimeout(drawTimer);
    drawTimer = setTimeout(() => {
      if(drag || (sw && sw.on) || document.querySelector(".slide[style*='translate']")){ redraw(); return; }
      const v = S.stack[S.stack.length-1];
      if(v === "lists") renderLists(); else if(v === "search") renderSearch();
      else if(v === "list"){ if(S.lists.some(l => l.id === S.curList)) renderList(); else ACT.tabLists(); }
    }, 200);
  }

  /* ---------- envoi ---------- */
  function touch(){ if(!live || hold) return; clearTimeout(timer); timer = setTimeout(flush, 250); }
  function flush(){
    if(!live || hold) return;
    const ops = [], refetch = [], stamp = () => ({u:FV().serverTimestamp(), by:uid});
    for(const st of ["lists", "items"]){
      const ids = new Set();
      for(const o of S[st]){
        ids.add(o.id);
        const k = st + "/" + o.id, v = norm[st](o), sh = shadow.get(k), b = sh && sh.v;
        if(!b){ ops.push([k, "set", {...v, deleted:false, ...stamp()}, v]); continue; }
        const d = {};
        for(const f in v) if(!same(v[f], b[f])){
          if(f === "qty" && num(v.qty) && num(b.qty)) d.qty = FV().increment(v.qty - b.qty);
          else if(f === "cats" && b.cats.every(c => v.cats.includes(c)) && v.cats.length > b.cats.length) d.cats = FV().arrayUnion(...v.cats.filter(c => !b.cats.includes(c)));
          else d[f] = v[f];
        }
        if(Object.keys(d).length) ops.push([k, "update", {...d, ...stamp()}, v]);
      }
      for(const [k, sh] of shadow) if(sh.v && k.startsWith(st + "/") && !ids.has(k.slice(st.length + 1))){
        if(role === "owner") ops.push([k, "update", {deleted:true, ...stamp()}, null]); else refetch.push(k);
      }
    }
    // l'historique part dans le même envoi que le mouvement : son identifiant unique ne peut être créé
    // qu'une fois (règles Firebase), donc un envoi répété par accident est refusé en entier.
    const lg = logs.splice(0);
    for(let i = 0; i < ops.length || lg.length; i += 400){
      const part = ops.slice(i, i + 400), b = fs.batch();
      for(const l of lg.splice(0, 50)) b.set(fs.doc("log/" + l.id), {...l.d, t:FV().serverTimestamp()});
      for(const [k, kind, d, v] of part){ b[kind](fs.doc(k), d); shadow.set(k, {v, u:(shadow.get(k) || {}).u || ""}); }
      send(b.commit(), part.map(p => p[0]));
      saveShadow(part.map(p => p[0]));
    }
    if(refetch.length) reload(refetch);
    paint();
  }
  function send(p, keys){
    pending++;
    p.then(() => { pending--; paint(); }, e => { pending--; paint(); toast(e.code === "permission-denied" ? "Modification refusée : réservée au propriétaire" : "Envoi refusé : " + (e.code || e.message), 4000); reload(keys); });
  }
  async function reload(keys){
    // reprendre la version du serveur (modification refusée)
    for(const k of keys) try{
      const d = await fs.doc(k).get({source:"server"}), [st, id] = k.split("/");
      if(d.exists) apply(st, [d], true);
      else { shadow.delete(k); saveShadow([k]); const i = S[st].findIndex(o => o.id === id); if(i >= 0){ S[st].splice(i, 1); await del(st, id); } redraw(); }
    }catch(e){}
  }
  function log(e){
    if(!live) return;
    logs.push({id:Date.now().toString(36) + Math.random().toString(36).slice(2, 12), d:{by:uid, who:LS("name") || "", listId:e.listId || "", itemId:e.itemId || "", name:String(e.name || "").slice(0, 300), qty:e.qty ?? null, action:e.action, d:e.d ?? null}});
    touch();
  }

  /* ---------- réception ---------- */
  const uKey = u => String(u.seconds).padStart(12, "0") + "." + String(u.nanoseconds).padStart(9, "0");
  function apply(st, docs, force){
    const puts = [], dels = [], keys = []; let again = false;
    for(const doc of docs){
      const r = doc.data(); if(doc.metadata.hasPendingWrites || !r.u) continue;
      const id = doc.id, k = st + "/" + id, sh = shadow.get(k), uk = uKey(r.u);
      if(!force && sh && sh.u && sh.u >= uk) continue;
      const i = S[st].findIndex(o => o.id === id); keys.push(k);
      if(r.deleted){ shadow.set(k, {v:null, u:uk}); if(i >= 0){ S[st].splice(i, 1); dels.push(id); } continue; }
      const v = norm[st](r), b = sh && sh.v; shadow.set(k, {v, u:uk});
      if(i < 0){
        if(b && !force) { again = true; continue; }      // supprimé ici, pas encore envoyé
        const o = {id, ...v}; if(st === "items") Object.assign(o, {star:false, thumb:null, hasPhoto:false, checkedAt:null});
        S[st].push(o); puts.push(o); continue;
      }
      const o = S[st][i], cur = norm[st](o), before = cur.qty;
      for(const f in v){
        if(force || !b || same(cur[f], b[f])){ if(!same(cur[f], v[f])) o[f] = v[f]; }
        else { again = true; if(f === "qty" && num(cur.qty) && num(b.qty) && num(v.qty)) o.qty = v.qty + cur.qty - b.qty; }
      }
      if(st === "items" && !force && r.by === uid && before !== o.qty){
        // mouvements croisés : remettre la barre rouge en accord avec la quantité finale
        const z = qtyZero(o.qty); if(z !== qtyZero(before) && o.checked !== z){ o.checked = z; again = true; }
      }
      puts.push(o);
    }
    if(!keys.length) return Promise.resolve();
    saveShadow(keys); redraw(); if(again) touch();
    return tx(st === "items" ? ["items", "photos"] : [st], "readwrite", t => {
      puts.forEach(o => t.objectStore(st).put(o)); dels.forEach(id => { t.objectStore(st).delete(id); if(st === "items") t.objectStore("photos").delete(id); });
    });
  }
  const cursor = st => { const c = (LS("cur_" + st) || "0.0").split("."); return new firebase.firestore.Timestamp(+c[0], +c[1]); };
  function advance(st, docs, f){
    let m = LS("cur_" + st) || "", best = m ? uKey(cursor(st)) : "";
    for(const d of docs){ const u = d.data()[f]; if(!d.metadata.hasPendingWrites && u && uKey(u) > best){ best = uKey(u); m = u.seconds + "." + u.nanoseconds; } }
    LSet("cur_" + st, m);
  }
  function lost(e){
    if(e.code === "permission-denied"){ stopSubs(); live = false; online = false; set("error", role === "owner" ? "Accès refusé : vérifiez les règles Firebase" : "Accès retiré par le propriétaire"); }
    else set("error", "Erreur de synchronisation : " + (e.code || e.message));
  }
  function stopSubs(){ subs.forEach(f => f()); subs = []; }
  function listen(){
    stopSubs(); live = true; set("on");
    for(const st of ["lists", "items"])
      subs.push(fs.collection(st).where("u", ">", cursor(st)).orderBy("u").onSnapshot({includeMetadataChanges:true}, snap => {
        const docs = snap.docChanges({includeMetadataChanges:true}).filter(c => c.type !== "removed").map(c => c.doc);
        online = !snap.metadata.fromCache; paint();
        const p = apply(st, docs); if(online) p.then(() => advance(st, docs, "u"));
      }, lost));
    subs.push(fs.collection("log").where("t", ">", cursor("log")).orderBy("t").onSnapshot(snap => {
      const docs = snap.docChanges().filter(c => c.type !== "removed").map(c => c.doc), add = [];
      for(const d of docs){ const r = d.data(); if(!r.t || r.by === uid || S.log.some(e => e.rid === d.id)) continue; add.push({rid:d.id, t:r.t.toMillis(), listId:r.listId, itemId:r.itemId, name:r.name, qty:r.qty, action:r.action, d:r.d, who:r.who}); }
      if(add.length){ S.log.push(...add); tx("log", "readwrite", t => add.forEach(e => t.objectStore("log").add(e))); redraw(); }
      if(!snap.metadata.fromCache) advance("log", docs, "t");
    }, () => {}));
    if(role === "owner") subs.push(fs.collection("members").onSnapshot(snap => {
      members = snap.docs.map(d => ({id:d.id, ...d.data()})).sort((a, b) => (a.ok ? 1 : 0) - (b.ok ? 1 : 0) || coll.compare(a.name, b.name));
      const wait = members.filter(m => !m.ok);
      if(known) wait.filter(m => !known.has(m.id)).forEach(askAccept);
      else if(wait.length) toast(`${wait.length} téléphone(s) en attente : Paramètres → Synchronisation`, 4000);
      known = new Set(members.map(m => m.id));
    }, () => {}));
    pending++; fs.waitForPendingWrites().catch(() => {}).then(() => { pending--; paint(); });
    flush();
  }

  /* ---------- démarrage ---------- */
  const script = src => new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("Module de synchronisation absent")); document.head.appendChild(s); });
  async function boot(c){
    if(fs) return;
    if(!window.firebase) for(const m of ["app", "auth", "firestore"]) await script(`fb/firebase-${m}-compat.js`);
    firebase.initializeApp({apiKey:c.k, projectId:c.p, appId:c.a, authDomain:c.p + ".firebaseapp.com"});
    auth = firebase.auth(); fs = firebase.firestore();
    if(window.PDR_EMU){ auth.useEmulator(PDR_EMU.auth, {disableWarnings:true}); fs.useEmulator(PDR_EMU.host, PDR_EMU.port); }
    try{ await fs.enablePersistence(); }catch(e){ console.warn("persistence", e.code); }
    await openS(); (await sTx("readonly", s => s.getAll()) || []).forEach(x => shadow.set(x.k, {v:x.v, u:x.u}));
  }
  const user = () => new Promise(res => { const f = auth.onAuthStateChanged(u => { f(); res(u); }); });
  async function start(){
    paint(); if(!cfg || !role) return;
    set("start");
    try{
      await boot(cfg); const u = await user();
      if(!u){ set("error", "Reconnectez-vous : Paramètres → Synchronisation"); return; }
      uid = u.uid;
      if(LS("ready")) listen(); else if(role === "member") waitOk(); else set("error", "Configuration non terminée");
    }catch(e){ set("error", e.message); }
  }
  function waitOk(){
    set("wait");
    const f = fs.doc("members/" + uid).onSnapshot(async d => {
      if(!d.exists || !d.data().ok) return;
      f(); const done = busy("Téléchargement des listes…");
      try{ await adopt(); LSet("ready", "1"); listen(); toast("Synchronisation activée"); }catch(e){ set("error", "Téléchargement impossible : " + (e.code || e.message)); }
      done();
    }, e => set("error", "Erreur : " + (e.code || e.message)));
  }
  async function adopt(){
    // remplacer les données locales par celles du serveur (photos et favoris gardés si la pièce est la même)
    const got = {};
    for(const st of ["lists", "items"]) got[st] = (await fs.collection(st).where("deleted", "==", false).get({source:"server"})).docs;
    hold++;
    try{
      shadow.clear(); await sTx("readwrite", s => { s.clear(); });
      for(const st of ["lists", "items"]){
        const old = new Map(S[st].map(o => [o.id, o]));
        S[st] = got[st].map(d => { const o = {...(old.get(d.id) || (st === "items" ? {star:false, thumb:null, hasPhoto:false} : {})), id:d.id, ...norm[st](d.data())}; shadow.set(st + "/" + d.id, {v:norm[st](o), u:uKey(d.data().u)}); return o; });
        await tx(st, "readwrite", t => { t.objectStore(st).clear(); S[st].forEach(o => t.objectStore(st).put(o)); });
        LSet("cur_" + st, null); advance(st, got[st], "u");
      }
      await saveShadow([...shadow.keys()]);
      const n = firebase.firestore.Timestamp.now(); LSet("cur_log", n.seconds + "." + n.nanoseconds);
      S.stack = ["lists"]; renderLists(); show("lists");
    } finally { hold--; }
  }

  /* ---------- configuration (QR) ---------- */
  function form(title, fields, okTxt){
    return new Promise(res => {
      const s = document.createElement("div"); s.className = "scrim center";
      s.innerHTML = `<div class="dialog"><h2>${esc(title)}</h2>${fields.map(f => `<input type="${f.t}" placeholder="${esc(f.p)}" autocomplete="off" autocapitalize="${f.t === "text" ? "words" : "none"}" maxlength="${f.t === "text" ? 40 : 200}" style="margin-bottom:10px">`).join("")}<div class="btns"><button data-r="0">Annuler</button><button data-r="1">${esc(okTxt)}</button></div></div>`;
      s.addEventListener("click", e => { const b = e.target.closest("button"); if(!b && e.target !== s) return; const v = [...s.querySelectorAll("input")].map(i => i.value); s.remove(); res(b && b.dataset.r === "1" ? v : null); });
      document.body.appendChild(s); setTimeout(() => s.querySelector("input").focus(), 60);
    });
  }
  function onQR(t){
    let c; try{ c = JSON.parse(atob(t.slice(8))); }catch(e){} if(!c || !c.k || !c.p || !c.a){ toast("QR de synchronisation invalide"); return; }
    if(role){ toast("Ce téléphone est déjà synchronisé"); return; }
    sheet("Synchronisation", [{k:"join", t:"Rejoindre les listes partagées", i:layers}, {k:"own", t:"Je suis le propriétaire", i:pencil}], k => k === "own" ? setupOwner(c) : setupMember(c));
  }
  const errTxt = e => ({"auth/invalid-credential":"E-mail ou mot de passe incorrect", "auth/wrong-password":"E-mail ou mot de passe incorrect", "auth/user-not-found":"E-mail ou mot de passe incorrect", "auth/invalid-email":"E-mail invalide",
    "auth/network-request-failed":"Pas de connexion internet", "unavailable":"Pas de connexion internet", "auth/operation-not-allowed":"Mode de connexion non activé dans Firebase (Authentication → Sign-in method)",
    "auth/admin-restricted-operation":"Connexion anonyme non activée dans Firebase", "permission-denied":"Accès refusé : les règles Firebase ne sont pas encore publiées, ou ce compte n'est pas le propriétaire"}[e.code] || e.code || e.message);
  async function setupOwner(c){
    const v = await form("Compte propriétaire", [{t:"email", p:"E-mail"}, {t:"password", p:"Mot de passe"}], "Se connecter"); if(!v) return;
    let done = busy("Connexion…");
    try{
      await boot(c); uid = (await auth.signInWithEmailAndPassword(v[0].trim(), v[1])).user.uid;
      const n = (await fs.collection("lists").limit(1).get({source:"server"})).size; done();
      if(n){
        if(!await confirmBox("Listes déjà partagées", "Les listes de ce téléphone seront remplacées par les listes partagées. Exportez d'abord une sauvegarde si besoin.", "Remplacer")) return auth.signOut();
        done = busy("Téléchargement des listes…"); await adopt();
      } else {
        if(!await confirmBox("Partager vos listes ?", `${S.lists.length} liste(s) et ${S.items.length} pièce(s) de ce téléphone seront envoyées. Avez-vous exporté une sauvegarde ?`, "Oui, partager")) return auth.signOut();
        const t = firebase.firestore.Timestamp.now(); LSet("cur_log", t.seconds + "." + t.nanoseconds);
      }
      LSet("cfg", JSON.stringify(c)); LSet("name", "Propriétaire"); LSet("role", role = "owner"); LSet("ready", "1");
      listen(); toast("Synchronisation activée");
    }catch(e){ toast(errTxt(e), 6000); }
    done();
  }
  async function setupMember(c){
    if(S.items.length && !await confirmBox("Rejoindre ?", `Les ${S.items.length} pièce(s) de ce téléphone seront remplacées par les listes partagées. Exportez d'abord une sauvegarde si besoin.`, "Continuer")) return;
    const v = await form("Votre nom", [{t:"text", p:"Exemple : Ahmed"}], "Rejoindre"), name = v && v[0].trim(); if(!name) return;
    const done = busy("Connexion…");
    try{
      await boot(c); uid = (await auth.signInAnonymously()).user.uid;
      await fs.doc("members/" + uid).set({name, ok:false, at:FV().serverTimestamp()});
      LSet("cfg", JSON.stringify(c)); LSet("name", name); LSet("role", role = "member"); waitOk();
      toast("Demande envoyée au propriétaire", 4000);
    }catch(e){ toast(errTxt(e), 6000); }
    done();
  }

  /* ---------- menu Paramètres → Synchronisation ---------- */
  const setOk = (m, ok) => (ok ? fs.doc("members/" + m.id).update({ok:true}) : fs.doc("members/" + m.id).delete()).then(() => toast(ok ? m.name + " accepté" : m.name + " retiré"), e => toast(errTxt(e), 5000));
  async function askAccept(m){ if(await confirmBox("Nouveau téléphone", `« ${m.name} » demande à rejoindre vos listes.`, "Accepter")) setOk(m, true); }
  function phones(){
    if(!members.length){ toast("Aucun autre téléphone"); return; }
    sheet("Téléphones", members.map(m => ({k:m.id, t:m.name + (m.ok ? "" : " — en attente"), i:layers})), async id => {
      const m = members.find(x => x.id === id);
      if(!m.ok) sheet(m.name, [{k:"ok", t:"Accepter", i:layers}, {k:"no", t:"Refuser", i:layers, red:true}], k => setOk(m, k === "ok"));
      else if(await confirmBox(`Retirer ${m.name} ?`, "Ce téléphone ne recevra plus les listes et ne pourra plus les modifier.", "Retirer")) setOk(m, false);
    });
  }
  function invite(){
    const m = /^(\d+):([01]+)$/.exec(window.Android && Android.qr ? Android.qr("PDRSYNC:" + btoa(JSON.stringify(cfg || JSON.parse(LS("cfg"))))) : ""); if(!m) return;
    const n = +m[1], z = 6, cv = document.createElement("canvas"); cv.width = cv.height = (n + 8) * z; const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height); g.fillStyle = "#000";
    for(let i = 0; i < n * n; i++) if(m[2][i] === "1") g.fillRect((i % n + 4) * z, (Math.floor(i / n) + 4) * z, z, z);
    const s = document.createElement("div"); s.className = "scrim center"; s.innerHTML = `<div class="dialog"><h2>Inviter un téléphone</h2><p>Sur l'autre téléphone : ouvrez Listes PDR et scannez ce code avec le bouton scanner.</p><div class="btns"><button>Fermer</button></div></div>`;
    cv.style.cssText = "width:100%;image-rendering:pixelated;border-radius:6px"; s.querySelector("p").after(cv); s.onclick = e => { if(e.target === s || e.target.closest("button")) s.remove(); }; document.body.appendChild(s);
  }
  async function stop(){
    if(!await confirmBox("Arrêter la synchronisation ?", "Les listes restent sur ce téléphone, mais ses modifications ne seront plus partagées." + (pending ? " Attention : des modifications ne sont pas encore envoyées." : ""), "Arrêter")) return;
    live = false; stopSubs();
    try{ if(role === "member" && uid) await Promise.race([fs.doc("members/" + uid).delete(), new Promise(r => setTimeout(r, 3000))]); }catch(e){}
    try{ if(auth) await auth.signOut(); if(fs){ await fs.terminate(); await fs.clearPersistence(); } }catch(e){}
    ["cfg", "role", "name", "ready", "cur_lists", "cur_items", "cur_log"].forEach(k => LSet(k, null));
    if(sdb) await sTx("readwrite", s => { s.clear(); });
    location.reload();
  }
  function menu(){
    const ic = `<svg viewBox="0 0 24 24"><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M4 12h16"/></svg>`;
    if(!role){ sheet("Synchronisation", [{k:"scan", t:"Scanner le QR de synchronisation", i:ic}], () => ACT.scan()); return; }
    sheet("Synchronisation : " + text(), [...(role === "owner" && live ? [{k:"ph", t:`Téléphones (${members.length})`, i:layers}, {k:"qr", t:"Inviter un téléphone (QR)", i:ic}] : []), {k:"stop", t:"Arrêter la synchronisation", i:layers, red:true}],
      k => k === "ph" ? phones() : k === "qr" ? invite() : stop());
  }
  return {start, touch, flush, log, menu, onQR, locked, get name(){ return LS("name") || ""; }, get live(){ return live; }, hold(d){ hold += d; if(!hold) touch(); }, _t:{shadow, get state(){ return text(); }, get members(){ return members; }, setOk}};
})();
