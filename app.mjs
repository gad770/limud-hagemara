import {CHAPTERS, DEFAULT_SUGYA_SUMMARY} from './content/catalog.mjs';
import {reconcileCloudKeys} from './cloud-sync.mjs';
import {aramaicReading, plainSpeech, speechChunks, speechRates, speechText, studyTarget} from './study-tools.mjs';
(function(){
  document.documentElement.setAttribute('dir','rtl');
  document.documentElement.setAttribute('lang','he');

  // ---------- profiles (each child gets fully separate progress/coins/streak) ----------
  var PROFILES_KEY = 'gemaraProfilesV1';
  var PARENT_PIN_KEY = 'gemaraParentPinV1';
  var RESTORE_PENDING_KEY = 'gemaraRestorePendingV1';
  var RESTORE_NOTICE_KEY = 'gemaraRestoreNoticeOnce';
  var CLOUD_STATE_KEY = 'gemaraCloudSyncV1';
  var REMEMBERED_PROFILE_KEY = 'gemaraRememberedProfileV1';
  var LEGACY_KEYS = ['gemaraProgressV1','gemaraMetaV1','gemaraSrsV1','gemaraLastRecap','gemaraRulesSeen','gemaraRashiPrimerSeen','gemaraNikud','gemaraDifficulty','gemaraSeenTips','gemaraMissedWordsLog'];
  var DEFAULT_PROFILE_NAME = 'תלמיד/ה 1';
  var NEXT_NUM_KEY = 'gemaraNextPlayerNumberV1'; // global counter, NOT pKey-scoped: numbers must stay unique/ever-incrementing across all profiles
  function loadNextPlayerNumber(){
    try{ var v = parseInt(localStorage.getItem(NEXT_NUM_KEY)||'1',10); return isNaN(v) ? 1 : v; }catch(e){ return 1; }
  }
  function saveNextPlayerNumber(n){ try{ localStorage.setItem(NEXT_NUM_KEY, String(n)); }catch(e){} }
  function loadProfilesRaw(){
    try{ return JSON.parse(localStorage.getItem(PROFILES_KEY)||'null'); }catch(e){ return null; }
  }
  function saveProfilesRaw(p){ try{ localStorage.setItem(PROFILES_KEY, JSON.stringify(p)); }catch(e){} }
  function migrateLegacyKeysToProfile(pid){
    LEGACY_KEYS.forEach(function(k){
      try{
        var v = localStorage.getItem(k);
        if(v !== null && localStorage.getItem(k+':'+pid) === null){
          localStorage.setItem(k+':'+pid, v);
        }
      }catch(e){}
    });
  }
  function ensureProfiles(){
    var p = loadProfilesRaw();
    if(!p || !p.list || !p.list.length){
      p = {list:[{id:'p1', name:DEFAULT_PROFILE_NAME, icon:'👤', number:1, unclaimed:true, createdAt:Date.now()}], activeId:'p1'};
      migrateLegacyKeysToProfile('p1');
      saveNextPlayerNumber(2);
      saveProfilesRaw(p);
    }
    if(!p.activeId || !p.list.some(function(pr){ return pr.id === p.activeId; })){
      p.activeId = p.list[0].id;
      saveProfilesRaw(p);
    }
    // backfill a player number for any profile created before this feature existed
    var changed = false;
    p.list.forEach(function(pr){
      if(!pr.number){
        var n = loadNextPlayerNumber();
        pr.number = n;
        saveNextPlayerNumber(n+1);
        changed = true;
      }
    });
    if(changed){ saveProfilesRaw(p); }
    return p;
  }
  var profilesData = ensureProfiles();

  // ---------- ghost-profile cleanup ----------
  // Removes profiles that were opened but never used (no saved progress), so
  // the welcome list only shows real players. A profile is kept if it is the
  // active one, has any progress items, or was created less than 7 days ago
  // (protects a user who just registered and hasn't played yet).
  var GHOST_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
  function profileHasProgress(pid){
    try{
      var raw = localStorage.getItem('gemaraProgressV1:' + pid);
      if(!raw) return false;
      var obj = JSON.parse(raw);
      return !!obj && Object.keys(obj).length > 0;
    }catch(e){ return false; }
  }
  function removeProfileKeys(pid){
    try{
      var suffix = ':' + pid;
      var doomed = [];
      for(var i = 0; i < localStorage.length; i++){
        var k = localStorage.key(i);
        if(k && k.length > suffix.length && k.slice(-suffix.length) === suffix) doomed.push(k);
      }
      doomed.forEach(function(k){ try{ localStorage.removeItem(k); }catch(e){} });
    }catch(e){}
  }
  function cleanupGhostProfiles(){
    var now = Date.now();
    var keep = [];
    profilesData.list.forEach(function(p){
      if(p.id === profilesData.activeId){ keep.push(p); return; }
      if(profileHasProgress(p.id)){ keep.push(p); return; }
      var created = p.createdAt || 0; // legacy profiles have none → treated as old
      if(created && (now - created) < GHOST_GRACE_MS){ keep.push(p); return; }
      removeProfileKeys(p.id); // orphan keys (e.g. a stray pref) go too
    });
    if(keep.length !== profilesData.list.length){
      profilesData.list = keep;
      saveProfilesRaw(profilesData);
    }
  }
  cleanupGhostProfiles();

  var ACTIVE_PROFILE_ID = profilesData.activeId;

  // ---------- cloud sync (Firestore): name + PIN -> progress across devices ----------
  // Doc id = sha256('limud:' + name + ':' + pin) so knowing a name alone does not
  // reveal the document. 'usernames/<name>' marks claimed names for registration.
  var FB_CONFIG = {
    apiKey: "AIzaSyBarRGTOZBQ4_5uMm_K02D3CMSVpTQSOl8",
    authDomain: "limud-hagemara.firebaseapp.com",
    projectId: "limud-hagemara",
    storageBucket: "limud-hagemara.firebasestorage.app",
    messagingSenderId: "125281683484",
    appId: "1:125281683484:web:c9f806c3377311ea3cb7d9",
    measurementId: "G-6W1S9EWLY6"
  };
  var fdb = null, firebaseLoading = null;
  var cloudPushTimer = null, cloudPushRunning = false, cloudReady = false, cloudBooting = false;
  var suppressCloudPush = false;
  function setCloudStatus(state){
    var status = document.getElementById('cloudStatus');
    status.hidden = !state;
    status.textContent = {
      synced:'☁️ מסונכרן', saving:'⏳ מסנכרן…', offline:'⚠️ אופליין · נשמר במכשיר',
      error:'⚠️ לא מסונכרן · נשמר במכשיר'
    }[state] || '';
    document.getElementById('btnCloudRetry').hidden = state !== 'error';
  }
  function loadCloudScript(file){
    return new Promise(function(resolve,reject){
      var script = document.createElement('script');
      var timer = setTimeout(fail,3500);
      function fail(){ clearTimeout(timer); script.remove(); reject(new Error('Firebase SDK unavailable')); }
      script.src = 'https://www.gstatic.com/firebasejs/10.12.2/'+file;
      script.onload = function(){ clearTimeout(timer); resolve(); };
      script.onerror = fail;
      document.head.appendChild(script);
    });
  }
  function loadFirebase(){
    if(fdb) return Promise.resolve(fdb);
    if(!navigator.onLine) return Promise.reject(new Error('Offline'));
    if(!firebaseLoading){
      firebaseLoading = (async function(){
        if(!window.firebase) await loadCloudScript('firebase-app-compat.js');
        if(!window.firebase.firestore) await loadCloudScript('firebase-firestore-compat.js');
        if(!window.firebase.apps.length) window.firebase.initializeApp(FB_CONFIG);
        fdb = window.firebase.firestore();
        return fdb;
      })().catch(function(error){ firebaseLoading = null; throw error; });
    }
    return firebaseLoading;
  }
  function sha256hex(t){
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)).then(function(buf){
      return Array.prototype.map.call(new Uint8Array(buf), function(b){ return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }
  function cloudDocId(name, pin){ return sha256hex('limud:' + normalizeProfileName(name).toLowerCase() + ':' + pin); }
  function cloudProfile(){ var p = activeProfile(); return (p && p.cloudId) ? p : null; }
  function readCloudState(pid){
    try{ return JSON.parse(localStorage.getItem(CLOUD_STATE_KEY+':'+pid)) || {seenAt:0, seq:0, dirty:{}}; }
    catch(e){ return {seenAt:0, seq:0, dirty:{}}; }
  }
  function saveCloudState(pid,state){ localStorage.setItem(CLOUD_STATE_KEY+':'+pid,JSON.stringify(state)); }
  function profileCloudKeys(pid){
    var out = {};
    Object.keys(BACKUP_KEYS).forEach(function(key){
      var value = localStorage.getItem(key+':'+pid);
      if(value !== null) out[key] = value;
    });
    return out;
  }
  function safeCloudData(data){
    var keys = {}, keyUpdatedAt = {};
    if(!backupObject(data.keys) || !Number.isSafeInteger(data.updatedAt)) throw new Error('Invalid cloud snapshot');
    Object.keys(BACKUP_KEYS).forEach(function(key){
      if(Object.hasOwn(data.keys,key)){
        var raw = data.keys[key];
        if(!validBackupValue(key,raw)) throw new Error('Invalid cloud field: '+key);
        keys[key] = raw;
      }
      var at = data.keyUpdatedAt && data.keyUpdatedAt[key];
      if(Number.isSafeInteger(at)) keyUpdatedAt[key] = at;
    });
    return {keys:keys, keyUpdatedAt:keyUpdatedAt, updatedAt:data.updatedAt};
  }
  function applyCloudData(profile, remote, sent, restore){
    var state = readCloudState(profile.id);
    if(remote.updatedAt < state.seenAt) return false;
    var pendingKey = RESTORE_PENDING_KEY+':'+profile.id;
    var activeRestore = localStorage.getItem(pendingKey);
    if(activeRestore && activeRestore !== restore) return false;
    var changed = false;
    var firstPull = !sent && state.seenAt === 0;
    var firstMerge = firstPull ? reconcileCloudKeys(remote,profileCloudKeys(profile.id),{
      gemaraProgressV1:{before:null,at:0}, gemaraSrsV1:{before:null,at:0}
    },0).keys : null;
    suppressCloudPush = true;
    try{
      Object.keys(BACKUP_KEYS).forEach(function(key){
        var dirty = state.dirty[key];
        var value = remote.keys[key] ?? null;
        if(dirty && (!sent || sent[key]?.seq !== dirty.seq)){
          if(sent) dirty.before = value;
          return;
        }
        var storageKey = key+':'+profile.id;
        var current = localStorage.getItem(storageKey);
        if(firstPull && current !== null){
          var merged = value === null ? current : firstMerge[key] ?? value;
          if(merged !== value){
            state.dirty[key] = {before:value, at:Date.now(), seq:++state.seq};
            if(merged !== current){ localStorage.setItem(storageKey,merged); changed = true; }
            return;
          }
        }
        if(current !== value){
          if(value === null) localStorage.removeItem(storageKey);
          else localStorage.setItem(storageKey,value);
          changed = true;
        }
        delete state.dirty[key];
      });
      if(restore && activeRestore === restore) localStorage.removeItem(pendingKey);
      state.seenAt = remote.updatedAt;
      saveCloudState(profile.id,state);
    } finally { suppressCloudPush = false; }
    return changed;
  }
  function refreshFromCloud(atBoot){
    progress = lsLoadAll();
    meta = loadMeta();
    srsState = srsLoad();
    nikudOn = localStorage.getItem(pKey('gemaraNikud')) !== 'off';
    difficultyMode = localStorage.getItem(pKey('gemaraDifficulty')) === 'advanced' ? 'advanced' : 'beginner';
    renderSpeechRate();
    try{ seenTips = JSON.parse(localStorage.getItem(pKey('gemaraSeenTips')) || '{}'); }catch(e){ seenTips = {}; }
    if(atBoot){
      var savedChapter = localStorage.getItem(ACTIVE_CHAPTER_KEY);
      activeChapterId = CHAPTERS.some(function(ch){ return ch.id === savedChapter; }) ? savedChapter : 'hamafkid';
      return;
    }
    applyStudyTheme();
    renderNikudBtn(); renderDifficultyBtn(); renderTop(); renderMap(); refreshVisibleGemaraText();
    if(currentView === 'parent-dashboard') renderParentDashboard();
  }
  async function pushCloudChanges(){
    var profile = cloudProfile();
    if(!profile || !cloudReady || cloudPushRunning || !navigator.onLine) return;
    var state = readCloudState(profile.id);
    var restore = localStorage.getItem(RESTORE_PENDING_KEY+':'+profile.id);
    if(!restore && !Object.keys(state.dirty).length) return;
    var local = profileCloudKeys(profile.id);
    cloudPushRunning = true;
    setCloudStatus('saving');
    try{
      var firestore = await loadFirebase();
      var ref = firestore.collection('users').doc(profile.cloudId);
      var saved = await firestore.runTransaction(async function(tx){
        var snapshot = await tx.get(ref);
        if(!snapshot.exists) throw new Error('Cloud profile missing');
        var remote = restore ? {updatedAt:snapshot.data().updatedAt} : safeCloudData(snapshot.data());
        var next = reconcileCloudKeys(remote,local,state.dirty,Date.now(),!!restore);
        tx.update(ref,next);
        return next;
      });
      if(applyCloudData(profile,saved,state.dirty,restore)) refreshFromCloud(false);
      cloudPushRunning = false;
      if(localStorage.getItem(RESTORE_PENDING_KEY+':'+profile.id) || Object.keys(readCloudState(profile.id).dirty).length) scheduleCloudPush();
      else setCloudStatus('synced');
    } catch(e){
      cloudPushRunning = false;
      setCloudStatus(navigator.onLine ? 'error' : 'offline');
    }
  }
  function scheduleCloudPush(){
    if(suppressCloudPush || !cloudProfile()) return;
    if(!navigator.onLine){ setCloudStatus('offline'); return; }
    setCloudStatus('saving');
    if(!cloudReady || cloudPushRunning) return;
    clearTimeout(cloudPushTimer);
    cloudPushTimer = setTimeout(pushCloudChanges,750);
  }
  (function(){
    var orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function(k, v){
      k = String(k);
      var sfx = ':'+ACTIVE_PROFILE_ID;
      var key = k.endsWith(sfx) ? k.slice(0,-sfx.length) : '';
      var track = !suppressCloudPush && this === localStorage && cloudProfile() && Object.hasOwn(BACKUP_KEYS || {}, key);
      var old = track ? this.getItem(k) : null;
      orig.call(this, k, v);
      if(!track || old === String(v)) return;
      var state = readCloudState(ACTIVE_PROFILE_ID);
      var dirty = state.dirty[key];
      state.dirty[key] = {before:dirty ? dirty.before : old, at:Date.now(), seq:++state.seq};
      try{ saveCloudState(ACTIVE_PROFILE_ID,state); scheduleCloudPush(); }
      catch(e){ setCloudStatus('error'); }
    };
  })();
  async function cloudPullForProfile(prof, atBoot){
    if(!prof) { setCloudStatus(''); return; }
    if(!navigator.onLine) { setCloudStatus('offline'); return; }
    setCloudStatus('saving');
    var timer;
    try{
      var d = await Promise.race([
        loadFirebase().then(function(firestore){ return firestore.collection('users').doc(prof.cloudId).get({source:'server'}); }),
        new Promise(function(_,reject){ timer = setTimeout(function(){ reject(new Error('Sync timeout')); },4500); })
      ]);
      if(!d.exists) throw new Error('Cloud profile missing');
      var remote = safeCloudData(d.data());
      if(remote.updatedAt < readCloudState(prof.id).seenAt) throw new Error('Cloud version older than local');
      if(applyCloudData(prof,remote,null,null)) refreshFromCloud(atBoot);
      setCloudStatus('synced');
    }catch(e){ setCloudStatus(navigator.onLine ? 'error' : 'offline'); }
    finally { clearTimeout(timer); }
  }
  function setWelcomeMsg(t, color){
    var el = document.getElementById('welcomeCloudMsg');
    if(el){ el.textContent = t || ''; el.style.color = color || '#b91c1c'; }
  }
  function findCloudProfile(name){
    var normalized = normalizeProfileName(name).toLowerCase();
    return profilesData.list.find(function(p){ return normalizeProfileName(p.name).toLowerCase() === normalized; }) ||
      (profilesData.list.length === 1 && profilesData.list[0].unclaimed ? profilesData.list[0] : null);
  }
  async function cloudSignInOrRegister(name, pin, remember){
    var norm = normalizeProfileName(name);
    if(!norm){ setWelcomeMsg('קודם מקלידים שם, ואז קוד'); return; }
    if(!navigator.onLine){ setWelcomeMsg('אין חיבור לענן כרגע. אפשר להיכנס לפרופיל מקומי בלי קוד.'); return; }
    if(norm.includes('/') || norm.length > 100 || norm === '.' || norm === '..' || /^__.*__$/.test(norm)){
      setWelcomeMsg('בחרו שם אחר לסנכרון.'); return;
    }
    if(!/^\d{4,8}$/.test(pin)){ setWelcomeMsg('קוד הסנכרון הוא 4 עד 8 ספרות'); return; }
    if(cloudBooting) return;
    cloudBooting = true;
    setWelcomeMsg('מתחבר לענן...', '#334155');
    try{
      var firestore = await loadFirebase();
      var docId = await cloudDocId(norm, pin);
      var user = firestore.collection('users').doc(docId);
      var claim = firestore.collection('usernames').doc(norm.toLowerCase());
      var syncTarget = findCloudProfile(norm);
      var cloudName = await firestore.runTransaction(async function(tx){
        var existing = await tx.get(user);
        if(existing.exists) return existing.data().name;
        var claimDoc = await tx.get(claim);
        if(claimDoc.exists) return null;
        var now = Date.now();
        tx.set(claim,{claimed:true, name:norm, createdAt:now});
        tx.set(user,{name:norm, createdAt:now, updatedAt:now, keys:syncTarget && !syncTarget.cloudId ? profileCloudKeys(syncTarget.id) : {}});
        return norm;
      });
      if(cloudName === null){ setWelcomeMsg('השם תפוס — כנראה שהקוד שגוי'); return; }
      cloudAttachProfile(docId, cloudName, remember);
    }catch(e){ setWelcomeMsg('שגיאת תקשורת — נסו שוב, או היכנסו לפרופיל המקומי בלי קוד.'); }
    finally { cloudBooting = false; }
  }
  function cloudAttachProfile(docId, name, remember){
    var prof = findCloudProfile(name);
    if(!prof){
      var only = profilesData.list.length === 1 ? profilesData.list[0] : null;
      if(only && (only.unclaimed || only.name === DEFAULT_PROFILE_NAME)){
        prof = only; prof.name = normalizeProfileName(name); delete prof.unclaimed;
      } else {
        prof = {id: 'p' + Date.now(), name: normalizeProfileName(name), icon: '👤', number: loadNextPlayerNumber(), createdAt: Date.now()};
        profilesData.list.push(prof); saveNextPlayerNumber(prof.number + 1);
      }
    }
    prof.name = normalizeProfileName(name);
    delete prof.unclaimed;
    prof.cloudId = docId;
    profilesData.activeId = prof.id;
    saveProfilesRaw(profilesData);
    rememberProfile(remember ? prof.id : null);
    try{ sessionStorage.setItem(WELCOME_RESOLVED_KEY, '1'); }catch(e){}
    location.reload();
  }
  function pKey(base){ return base + ':' + ACTIVE_PROFILE_ID; }
  // the 'למעשה' lines (sugya.halacha) are hidden until a rabbi approves them; set to true to show them again
  var HALACHA_APPROVED = false;
  // a sugya marked `rabbiApproved: true` in its content was reviewed by a rabbi: it gets a badge and shows its 'למעשה' line
  function halachaVisible(sugya){ return !!(sugya && sugya.halacha && sugya.halacha.text && (HALACHA_APPROVED || sugya.rabbiApproved === true)); }
  function activeProfile(){
    var found = null;
    profilesData.list.forEach(function(p){ if(p.id === ACTIVE_PROFILE_ID) found = p; });
    return found || profilesData.list[0];
  }
  function switchProfile(id){
    rememberProfile(null);
    profilesData.activeId = id;
    saveProfilesRaw(profilesData);
    try{ sessionStorage.setItem(WELCOME_RESOLVED_KEY, '1'); }catch(e){}
    location.reload();
  }
  function addProfile(name){
    var id = 'p' + (Date.now());
    var num = loadNextPlayerNumber();
    profilesData.list.push({id:id, name:name, icon:'👤', number:num, createdAt:Date.now()});
    saveNextPlayerNumber(num+1);
    switchProfile(id);
  }

  // ---------- profile selection ----------
  var WELCOME_RESOLVED_KEY = 'gemaraWelcomeResolvedOnce';
  function rememberProfile(id){
    try{
      if(id) localStorage.setItem(REMEMBERED_PROFILE_KEY,id);
      else localStorage.removeItem(REMEMBERED_PROFILE_KEY);
    }catch(e){}
  }
  function rememberedProfile(){
    try{
      var id = localStorage.getItem(REMEMBERED_PROFILE_KEY);
      return profilesData.list.some(function(p){ return p.id === id; }) ? id : null;
    }catch(e){ return null; }
  }
  function normalizeProfileName(s){ return (s||'').toString().trim().replace(/\s+/g,' '); }
  function findProfileByNameOrNumber(input){
    var norm = normalizeProfileName(input);
    if(!norm) return null;
    if(/^\d+$/.test(norm)){
      var num = parseInt(norm,10);
      var byNum = null;
      profilesData.list.forEach(function(p){ if(p.number === num) byNum = p; });
      if(byNum) return byNum;
    }
    var byName = null;
    profilesData.list.forEach(function(p){ if(normalizeProfileName(p.name) === norm) byName = p; });
    return byName;
  }
  function renderWelcomeQuickList(){
    var list = document.getElementById('welcomeQuickList');
    list.innerHTML = '';
    profilesData.list.forEach(function(p){
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      el.type = 'button';
      var icon = document.createElement('div'); icon.className = 'icon'; icon.textContent = profileAvatar(p);
      var meta = document.createElement('div'); meta.className = 'meta';
      var b = document.createElement('b'); b.textContent = p.name;
      var span = document.createElement('span'); span.textContent = 'מספר שחקן/נית #' + p.number;
      meta.appendChild(b); meta.appendChild(span);
      el.appendChild(icon); el.appendChild(meta);
      el.addEventListener('click', function(){ selectWelcomeProfile(p.id); });
      list.appendChild(el);
    });
  }
  function renderWelcomeNumberBanner(doShow){
    var el = document.getElementById('homeWelcomeNumber');
    if(doShow){
      el.hidden = false;
      el.textContent = 'שלום ' + activeProfile().name + '! מספר השחקן/נית שלך: #' + activeProfile().number;
    } else {
      el.hidden = true;
    }
  }
  async function continueBootAfterWelcome(showNumberBanner){
    if(cloudBooting || cloudReady) return;
    cloudBooting = true;
    await cloudPullForProfile(cloudProfile(),true);
    cloudReady = true;
    cloudBooting = false;
    var cloudState = readCloudState(ACTIVE_PROFILE_ID);
    if(cloudProfile() && (Object.keys(cloudState.dirty).length || localStorage.getItem(pKey(RESTORE_PENDING_KEY)))) scheduleCloudPush();
    touchDailyActivity();
    applyStudyTheme();
    renderNikudBtn(); renderDifficultyBtn(); renderSpeechRate(); renderTop(); renderMap(); renderHomePenalty();
    renderWelcomeNumberBanner(!!showNumberBanner);
    try{
      if(sessionStorage.getItem(RESTORE_NOTICE_KEY) === ACTIVE_PROFILE_ID){
        document.getElementById('homeRestore').hidden = false;
        sessionStorage.removeItem(RESTORE_NOTICE_KEY);
      }
    }catch(e){}
    var rulesSeen = false, whySeen = false;
    try{ rulesSeen = localStorage.getItem(RULES_SEEN_KEY) === '1'; }catch(e){}
    try{ whySeen = localStorage.getItem(WHY_SEEN_KEY) === '1'; }catch(e){}
    if(!whySeen){ openWhy(rulesSeen ? 'home' : 'rules'); }
    else if(!rulesSeen){ openRules('home'); }
    else { show('home'); }
  }
  function selectWelcomeProfile(id){
    if(cloudBooting) return;
    rememberProfile(document.getElementById('welcomeRemember').checked ? id : null);
    if(id === ACTIVE_PROFILE_ID){
      saveProfilesRaw(profilesData);
      continueBootAfterWelcome(true);
    } else {
      profilesData.activeId = id;
      saveProfilesRaw(profilesData);
      try{ sessionStorage.setItem(WELCOME_RESOLVED_KEY, '1'); }catch(e){}
      location.reload();
    }
  }
  function handleWelcomeSubmit(rawInput){
    if(cloudBooting) return;
    var norm = normalizeProfileName(rawInput);
    if(!norm) return;
    var existing = findProfileByNameOrNumber(norm);
    if(existing){ selectWelcomeProfile(existing.id); return; }
    var only = profilesData.list.length === 1 ? profilesData.list[0] : null;
    var claimable = only && (only.unclaimed || only.name === DEFAULT_PROFILE_NAME);
    if(claimable){
      only.name = norm;
      delete only.unclaimed;
      saveProfilesRaw(profilesData);
      selectWelcomeProfile(only.id);
      return;
    }
    var id = 'p' + Date.now();
    var num = loadNextPlayerNumber();
    profilesData.list.push({id:id, name:norm, icon:'👤', number:num, createdAt:Date.now()});
    saveNextPlayerNumber(num+1);
    selectWelcomeProfile(id);
  }

  // ---------- content ----------
  var chapterData = new Map(), chapterRequests = new Map(), mishnaById = new Map();
  var DICTIONARY = [], SUGYA_BY_ID = Object.create(null);
  var ARAM_WORDS = [], ARAM_PHRASES = [], ARAM_SAGES = [], ARAM_STATS = {}, aramaicRequest;
  var catalogSugyas = new Set(CHAPTERS.flatMap(function(ch){ return ch.sugyaIds; }));
  function readContent(path){
    return fetch(new URL('./content/'+path+'.json',import.meta.url)).then(function(response){
      if(!response.ok) throw new Error('Content unavailable: '+path);
      return response.json();
    });
  }
  function loadChapter(id){
    if(chapterData.has(id)) return Promise.resolve(chapterData.get(id));
    if(!chapterRequests.has(id)){
      chapterRequests.set(id,readContent(id).then(function(data){
        chapterData.set(id,data);
        Object.assign(SUGYA_BY_ID,data.sugyas);
        Array.prototype.push.apply(DICTIONARY,data.dictionary);
        data.mishnas.forEach(function(line){ mishnaById.set(line.id,line); });
        return data;
      }).finally(function(){ chapterRequests.delete(id); }));
    }
    return chapterRequests.get(id);
  }
  function loadAramaic(){
    if(!aramaicRequest){
      aramaicRequest = readContent('aramaic').then(function(data){
        ARAM_WORDS = data.words; ARAM_PHRASES = data.phrases; ARAM_SAGES = data.sages; ARAM_STATS = data.stats;
        ARAM_N_LEVELS = Math.ceil(ARAM_WORDS.length / ARAM_LEVEL_SIZE);
      }).catch(function(error){ aramaicRequest = null; throw error; });
    }
    return aramaicRequest;
  }
  function learnedTermIndex(){
    var terms = new Set();
    CHAPTERS.forEach(function(ch){
      Object.keys(ch.terms).forEach(function(id){
        if(unitStudied(id)) ch.terms[id].forEach(function(term){ terms.add(term); });
      });
    });
    return Array.from(terms,function(term){ return {term:term}; });
  }
  async function loadReviewContent(includeMissed){
    var missed = includeMissed ? getMissedWordsLog() : {};
    var chapters = CHAPTERS.filter(function(ch){
      return ch.sugyaIds.some(function(id){ return unitStudied(id) || Object.hasOwn(missed,id); });
    });
    await Promise.all(chapters.map(function(ch){ return loadChapter(ch.id); }));
  }
  function contentNotice(text){
    var notice = document.getElementById('contentStatus');
    notice.textContent = text || '';
    notice.hidden = !text;
  }
  async function withContent(button,load,action){
    var from = currentView;
    button.disabled = true;
    contentNotice('⏳ טוען תוכן לימוד…');
    try{
      await load();
      if(currentView !== from) return;
      contentNotice('');
      action();
    }catch(e){
      if(currentView === from) contentNotice('התוכן לא זמין כרגע. התחברו לאינטרנט, טענו אותו ונסו שוב.');
    }finally {
      button.disabled = false;
    }
  }
  var RASHI_ALEF_BET = [
    {letter:'א', name:'אלף'}, {letter:'ב', name:'בית'}, {letter:'ג', name:'גימל'}, {letter:'ד', name:'דלת'},
    {letter:'ה', name:'הא'}, {letter:'ו', name:'וו'}, {letter:'ז', name:'זין'}, {letter:'ח', name:'חית'},
    {letter:'ט', name:'טית'}, {letter:'י', name:'יוד'}, {letter:'כ', name:'כף'}, {letter:'ל', name:'למד'},
    {letter:'מ', name:'מם'}, {letter:'נ', name:'נון'}, {letter:'ס', name:'סמך'}, {letter:'ע', name:'עין'},
    {letter:'פ', name:'פא'}, {letter:'צ', name:'צדי'}, {letter:'ק', name:'קוף'}, {letter:'ר', name:'ריש'},
    {letter:'ש', name:'שין'}, {letter:'ת', name:'תיו'}
  ];

  function aramKey(s){ return stripNikud(s||'').trim(); }

  function wordsThroughSugyas(sugyaIds){
    return DICTIONARY.filter(function(w){ return sugyaIds.indexOf(w.sugya) !== -1; });
  }
  function startCheckpoint(unitId, sugyaIds, n){
    var pool = sampleWords(wordsThroughSugyas(sugyaIds), n);
    openStation(pool, function(){
      dbSaveItem(unitId, {mastered:true, stars:3, bestScore:1});
      document.getElementById('summaryTitle').textContent = 'סיימת את התחנה!';
      document.getElementById('summaryText').textContent = 'עברת גם את משחק ההתאמה וגם את משחק הזיכרון על מילות הסוגיה. ככה המילים נחרטות בזיכרון!';
      show('summary');
    });
  }
  var ACTIVE_CHAPTER_KEY = pKey('gemaraActiveChapter');
  var STUDY_BOOKMARK_KEY = pKey('gemaraStudyBookmarkV1');
  var activeChapterId = 'hamafkid';
  try{ activeChapterId = localStorage.getItem(ACTIVE_CHAPTER_KEY) || 'hamafkid'; }catch(e){}
  if(!CHAPTERS.some(function(c){ return c.id === activeChapterId; })){ activeChapterId = 'hamafkid'; }
  function activeChapter(){ return CHAPTERS.filter(function(c){ return c.id === activeChapterId; })[0]; }
  function chapterFull(ch){
    var m = /^(.*?)\s*\(פרק ([^)]*)\)\s*$/.exec(ch.title);
    return m ? ('פרק ' + m[1] + ' (' + m[2] + ')') : ('פרק ' + ch.title);
  }
  function renderBrandMark(){
    var el = document.getElementById('brandChapter');
    if(el) el.textContent = 'בבא מציעא · ' + chapterFull(activeChapter());
  }
  function activeUnits(){ return chapterData.get(activeChapterId)?.units || activeChapter().units; }
  function readStudyBookmark(){
    try{ return JSON.parse(localStorage.getItem(STUDY_BOOKMARK_KEY)||'null'); }catch(e){ return null; }
  }
  function currentStudyTarget(){
    var saved = readStudyBookmark();
    return studyTarget(activeUnits(),progress,saved?.chapter === activeChapterId ? saved : null);
  }
  function saveStudyBookmark(id, state){
    try{ localStorage.setItem(STUDY_BOOKMARK_KEY,JSON.stringify(Object.assign({chapter:activeChapterId,id:id},state))); }catch(e){}
  }
  function clearStudyBookmark(id){
    if(id && readStudyBookmark()?.id !== id) return;
    try{ localStorage.removeItem(STUDY_BOOKMARK_KEY); }catch(e){}
  }
  function chapterDoneCount(ch){
    return ch.units.filter(function(u){ return !u.locked && progress[u.id] && progress[u.id].mastered; }).length;
  }
  function chapterTotalCount(ch){
    return ch.units.filter(function(u){ return !u.locked; }).length;
  }
  function switchChapter(id){
    if(id === activeChapterId) return;
    activeChapterId = id;
    try{ localStorage.setItem(ACTIVE_CHAPTER_KEY, id); }catch(e){}
    renderMap();
    renderTop();
    loadMapChapter();
    scrollMapToResume();
  }
  function loadMapChapter(){
    var id = activeChapterId;
    var status = document.getElementById('chapterLoadStatus'), retry = document.getElementById('btnRetryChapter');
    retry.hidden = true;
    if(chapterData.has(id)){ status.hidden = true; return; }
    status.hidden = false;
    status.textContent = '⏳ הפרק נטען…';
    loadChapter(id).then(function(){
      if(activeChapterId !== id || currentView !== 'map') return;
      status.hidden = true;
      renderMap();
      scrollMapToResume();
    }).catch(function(){
      if(activeChapterId !== id || currentView !== 'map') return;
      status.textContent = 'הפרק עדיין לא שמור במכשיר. התחברו לאינטרנט כדי לטעון אותו.';
      retry.hidden = false;
    });
  }
  document.getElementById('btnRetryChapter').addEventListener('click',loadMapChapter);
  // the map shows ONE chapter; the other chapters hide behind "החלפת פרק" so the unit list starts at the top of the phone screen
  var chapterPickerOpen = false;
  function renderChapterSwitcher(){
    var el = document.getElementById('chapterSwitcher');
    if(!el) return;
    el.innerHTML = '';
    var cur = CHAPTERS.find(function(ch){ return ch.id === activeChapterId; }) || CHAPTERS[0];
    var head = document.createElement('button');
    head.type = 'button';
    head.className = 'btn btn-primary chapter-current';
    head.setAttribute('aria-expanded', chapterPickerOpen ? 'true' : 'false');
    head.innerHTML = cur.icon + ' ' + cur.title + ' (' + chapterDoneCount(cur) + '/' + chapterTotalCount(cur) + ') · החלפת פרק ' + (chapterPickerOpen ? '▴' : '▾');
    head.addEventListener('click', function(){ chapterPickerOpen = !chapterPickerOpen; renderChapterSwitcher(); });
    el.appendChild(head);
    if(!chapterPickerOpen) return;
    CHAPTERS.forEach(function(ch){
      if(ch.id === activeChapterId) return;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn btn-ghost';
      b.innerHTML = ch.icon + ' ' + ch.title + ' (' + chapterDoneCount(ch) + '/' + chapterTotalCount(ch) + ')';
      b.addEventListener('click', function(){ chapterPickerOpen = false; switchChapter(ch.id); });
      el.appendChild(b);
    });
  }
  // ---------- map: resume at the last place ----------
  function lastUnitKey(){ return pKey('gemaraLastUnitV1'); }
  function readLastUnits(){ try{ return JSON.parse(localStorage.getItem(lastUnitKey())||'{}') || {}; }catch(e){ return {}; } }
  function rememberLastUnit(id){
    try{ var m = readLastUnits(); m[activeChapterId] = id; localStorage.setItem(lastUnitKey(), JSON.stringify(m)); }catch(e){}
  }
  function mapResumeId(){
    var units = activeUnits();
    var ids = units.map(function(u){ return u.id; });
    var saved = readStudyBookmark();
    if(saved && saved.chapter === activeChapterId && ids.indexOf(saved.id) >= 0) return saved.id;
    var last = readLastUnits()[activeChapterId];
    var li = ids.indexOf(last);
    if(li >= 0){
      if(!(progress[last] && progress[last].mastered)) return last;
      for(var i=li+1;i<units.length;i++){
        if(!units[i].locked && !(progress[units[i].id] && progress[units[i].id].mastered)) return units[i].id;
      }
    }
    var t = currentStudyTarget();
    return t && t.unit ? t.unit.id : null;
  }
  function scrollMapToResume(){
    var list = document.getElementById('unitList');
    if(!list) return;
    var el = list.querySelector('.unit-resume');
    if(el){ try{ el.scrollIntoView({block:'center'}); }catch(e){ el.scrollIntoView(); } }
  }

  var GREAT = ['כל הכבוד! תפסת בול!','וואו, הבנת את זה מצוין!','אתה ממש לומד כמו תלמיד חכם!','יפה מאוד, ראש גדול!'];
  var GOOD = ['יפה, אתה בכיוון הנכון!','כמעט מושלם — בוא נדייק עוד קצת','טוב מאוד, חסר רק פרט קטן'];
  var RETRY = ['לא נורא, בוא ננסה שוב — אתה קרוב!','כל טעות היא צעד בדרך להבנה, קדימה!','בוא נסתכל שוב על המשפט יחד'];
  function pick(arr){ return arr[Math.floor(Math.random()*arr.length)]; }

  // ---------- progress store ----------
  var LS_KEY = pKey('gemaraProgressV1');
  var progress = {};
  function lsLoadAll(){ try{ return JSON.parse(localStorage.getItem(LS_KEY)||'{}'); }catch(e){ return {}; } }
  function lsSave(){ try{ localStorage.setItem(LS_KEY, JSON.stringify(progress)); }catch(e){} }
  progress = lsLoadAll();

  function dbSaveItem(id, data, opts){
    opts = opts || {};
    var previous = progress[id] || {};
    var wasMastered = previous.mastered && !previous.skipped;
    if(data.skipped && wasMastered) return;
    var next = Object.assign({}, previous, data);
    if(data.mastered && !data.skipped){
      next.skipped = false;
      if(!wasMastered) next.completedOn = todayStr();
      next.stars = Math.max(wasMastered ? previous.stars || 0 : 0, data.stars || 0);
      next.bestScore = Math.max(wasMastered ? previous.bestScore || 0 : 0, data.bestScore || 0);
      if(!wasMastered && !opts.noAward) awardCompletion(data.stars || 1);
      else { logActiveDay(); saveMeta(); }
    } else if(wasMastered){
      next.mastered = true;
      next.stars = previous.stars;
    }
    progress[id] = next;
    lsSave();
    clearStudyBookmark(id);
    renderTop(); renderMap();
  }

  // ---------- coins & streak (motivation system) ----------
  var META_KEY = pKey('gemaraMetaV1');
  var freshPenalty = null; // set once per boot when a gap is detected, read by renderHomePenalty()
  var freshFreeze = 0;
  function defaultMeta(){
    return {coins:0, streak:0, lastActiveDate:null, creditedToday:false, dailyChallengeDate:null, badges:{}, adaptiveLevel:null,
      activeDatesLog:[], gapCheckDate:null, gapPaidDays:0, streakFreezes:0, shopOwned:[], shopAvatar:'', shopTheme:'', shopDecoration:''};
  }
  function loadMeta(){
    try{ return Object.assign(defaultMeta(), JSON.parse(localStorage.getItem(META_KEY)||'null') || {}); }
    catch(e){ return defaultMeta(); }
  }
  var meta = loadMeta();
  function saveMeta(){ try{ localStorage.setItem(META_KEY, JSON.stringify(meta)); }catch(e){} }
  function pad2(n){ return n<10 ? '0'+n : ''+n; }
  function dateStr(d){ return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate()); }
  function addDays(d, days){ var r = new Date(d.getTime()); r.setDate(r.getDate()+days); return r; }
  function todayStr(){ return dateStr(new Date()); }
  function touchDailyActivity(){
    var today = todayStr();
    if(meta.gapCheckDate === today || meta.lastActiveDate >= today) return;
    if(meta.lastActiveDate){
      var since = meta.lastActiveDate;
      if(meta.gapCheckDate && meta.gapCheckDate <= today){
        var checkedThrough = dateStr(addDays(new Date(meta.gapCheckDate+'T00:00:00'), -1));
        if(checkedThrough > since) since = checkedThrough;
      }
      var missedDays = countActionableMissedDays(since, today);
      var covered = meta.streak > 0 ? Math.min(meta.streakFreezes, missedDays) : 0;
      meta.streakFreezes -= covered;
      freshFreeze += covered;
      if(missedDays > covered){
        var paidDays = Math.min(missedDays - covered, Math.max(0, 3 - meta.gapPaidDays));
        var penalty = Math.min(meta.coins, paidDays * 5);
        var lostStreak = meta.streak > 0;
        meta.gapPaidDays += paidDays;
        meta.coins -= penalty;
        meta.streak = 0;
        if(lostStreak || penalty) freshPenalty = {missedDays:missedDays - covered, penalty:penalty, lostStreak:lostStreak};
      }
    }
    meta.gapCheckDate = today;
    meta.creditedToday = false;
    saveMeta();
  }
  // ---------- Shabbat/Yom-Tov-aware gap counting (a child can't use the app then, so these days never count as "missed") ----------
  // Israel one-day Yom Tov scheme (no 2nd-day diaspora dates) — this app is in Hebrew for an Israel-based family; flag for confirmation if that's wrong.
  var YOM_TOV_KEYS = {
    '1-tishri':1, '2-tishri':1,   // Rosh Hashana
    '10-tishri':1,                // Yom Kippur
    '15-tishri':1,                // Sukkot day 1
    '22-tishri':1,                // Shmini Atzeret / Simchat Torah
    '15-nisan':1, '21-nisan':1,   // Pesach day 1, day 7
    '6-sivan':1                   // Shavuot
    // Chol HaMoed deliberately excluded — computer use isn't forbidden then, only full Yom Tov/Shabbat are.
  };
  function isShabbatOrYomTov(d){
    if(d.getDay() === 6) return true; // Saturday
    var key = getHebrewTodayKey(d);
    return !!(key && YOM_TOV_KEYS[key]);
  }
  function countActionableMissedDays(lastActiveStr, todayStr2){
    var cur = addDays(new Date(lastActiveStr+'T00:00:00'), 1);
    var end = new Date(todayStr2+'T00:00:00');
    var count = 0;
    while(cur < end){
      if(!isShabbatOrYomTov(cur)) count++;
      cur = addDays(cur, 1);
    }
    return count;
  }
  var STEP_SKIP_PENALTY = 3;
  var SUGYA_SKIP_PENALTY = 40;
  function deductCoins(n){
    meta.coins = Math.max(0, meta.coins - n);
    saveMeta();
    renderTop();
  }
  function logActiveDay(){
    touchDailyActivity();
    var today = todayStr();
    if(!meta.creditedToday){
      meta.streak += 1;
      meta.creditedToday = true;
    }
    meta.lastActiveDate = today;
    meta.gapPaidDays = 0;
    if(meta.activeDatesLog.indexOf(today) === -1){
      meta.activeDatesLog.push(today);
      if(meta.activeDatesLog.length > 60) meta.activeDatesLog = meta.activeDatesLog.slice(-60);
    }
  }
  var lastAwardedStars = null;
  function awardCompletion(stars){
    var bonus = stars>=3 ? 15 : (stars===2 ? 5 : 0);
    logActiveDay();
    meta.coins += 10 + bonus;
    saveMeta();
    lastAwardedStars = stars;
  }
  var COMPETENCY_MESSAGES = {
    3: '⭐⭐⭐ הבנתם את זה ממש טוב!',
    2: '⭐⭐ הבנה טובה — עוד קצת תרגול ותהיה מושלמת.',
    1: '⭐ התחלה טובה — כדאי לחזור על הסוגיה הזאת כדי להבין אותה עד הסוף.'
  };
  function renderSummaryCompetency(){
    var el = document.getElementById('summaryCompetency');
    if(lastAwardedStars === null){ el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = '<b>'+(COMPETENCY_MESSAGES[lastAwardedStars] || '')+'</b>';
    lastAwardedStars = null;
  }
  // ---------- "fact of the day" — a non-interactive curiosity card, never spoils not-yet-learned content ----------
  var STATIC_FACTS = [
    'הפרק "המפקיד" הוא הפרק השלישי במסכת בבא מציעא — אחת משלוש ה"בבות" הגדולות (קמא, מציעא, בתרא) שבמקור היו מסכת אחת ענקית!',
    'המילה "מפקיד" פירושה מי שנותן חפץ לחברו כדי שישמור עליו — ומכאן שם הפרק כולו.',
    'הפרק שלכם מתפרש על פני יותר מעשרה דפים שלמים בגמרא — מדף ל״ג ועד דף מ״ד!',
    '"תיקו" — המילה שהגמרא משתמשת בה כששאלה נשארת פתוחה בלי פתרון — מופיעה כמה פעמים לאורך הפרק הזה, ואפילו בסופו ממש.',
    'כל סוגיה בפרק מתחילה בדרך כלל משאלה אמיתית שחכם אחד שאל חכם אחר — לפעמים לפני יותר מ-1,500 שנה!'
  ];
  function chapterStaticFacts(){
    var ch = activeChapter();
    var f = STATIC_FACTS.slice();
    if(ch.id === 'hamafkid') return f;
    f[0] = 'מסכת בבא מציעא היא אחת משלוש ה"בבות" הגדולות (קמא, מציעא, בתרא) שבמקור היו מסכת אחת ענקית!';
    f[2] = 'הפרק שלכם (' + chapterFull(ch) + ') נמצא ב' + ch.range + ' — כל דף בו הוא עולם שלם!';
    f.splice(1, 1);
    return f;
  }
  function getFactPool(){
    var pool = chapterStaticFacts();
    learnedDictionary().forEach(function(w){
      pool.push('ידעתם שהמילה "'+displayText(w.term)+'" אומרת "'+w.meaning+'"?');
    });
    chapterData.forEach(function(data){
      Object.keys(data.modern).forEach(function(sid){
        if(unitStudied(sid)) pool.push(data.modern[sid]);
      });
    });
    SAGES.forEach(function(s){ pool.push(s.background); });
    return pool;
  }
  function renderHomeFact(){
    var pool = getFactPool();
    var el = document.getElementById('homeFact');
    if(pool.length === 0){ el.hidden = true; return; }
    var daysSinceEpoch = Math.floor(Date.now()/86400000);
    var fact = pool[daysSinceEpoch % pool.length];
    el.hidden = false;
    el.innerHTML = '<b>💡 עובדה מסקרנת של היום:</b> ' + fact;
  }
  // ---------- Chabad chassidic-calendar date card (honest-absence: no entry for today → no card) ----------
  var CHABAD_DATES = {
    '9-kislev': {
      title: 'ט׳ בכסלו — יום הולדתו ויום ההילולא של האדמו"ר האמצעי',
      desc: 'רבי דובער שניאורי, "האדמו"ר האמצעי", האדמו"ר השני של חב"ד, נולד ביום הזה בשנת תקל״ד (1773) — ונסתלק באותו תאריך בדיוק, 54 שנה אחר כך, בשנת תקפ״ח (1827). לפי המסורת, כך קרה גם למשה רבנו, שנולד ונפטר באותו יום בשנה (ז׳ באדר).'
    },
    '10-kislev': {
      title: 'י׳ בכסלו — יום הגאולה של האדמו"ר האמצעי',
      desc: 'ביום הזה בשנת תקפ״ז (1826) שוחרר רבי דובער שניאורי, "האדמו"ר האמצעי", מהכלא בעיר ויטבסק, אחרי שנאסר באשמת שווא. היום נחגג כיום שמחה בחב"ד, ולא אומרים בו תחנון בתפילה.'
    },
    '19-kislev': {
      title: 'י״ט בכסלו — ראש השנה לחסידות',
      desc: 'ביום הזה בשנת תקנ״ט (1798) שוחרר רבי שניאור זלמן מליאדי, "אדמו"ר הזקן", מייסד חסידות חב"ד ומחבר ספר התניא, מהכלא בפטרבורג — אחרי שהוציאו עליו עלילת שווא. מאז נחגג היום כ"ראש השנה לחסידות", יום שבו נפתחים מחדש אוצרות פנימיות התורה. אותו יום עצמו הוא גם יום ההילולא של המגיד ממעזריטש, תלמידו הגדול של הבעל שם טוב.',
      story: 'אדמו"ר הזקן נאסר באשמת שקר שהעלילו עליו מתנגדי החסידות, ונחקר קשות בבית הכלא. הוא לא פחד, וענה לחוקרים בחוכמה ובביטחון, עד שהם עצמם התרשמו מצדקתו — ולבסוף שוחרר לחלוטין.'
    },
    '24-tevet': {
      title: 'כ״ד בטבת — יום ההילולא של אדמו"ר הזקן',
      desc: 'ביום הזה בשנת תקע״ג (1812) הסתלק רבי שניאור זלמן מליאדי, "אדמו"ר הזקן", מייסד חסידות חב"ד ומחבר ספר התניא.'
    },
    '5-tevet': {
      title: 'ה׳ בטבת — יום נצחון הספרים ("דידן נצח")',
      desc: 'ביום הזה בשנת תשמ״ז (1987) הכריע בית משפט פדרלי בארה״ב שספרי האוסף העצום של ספריית הרבי מליובאוויטש שייכים לכלל חסידי חב"ד ולא לאדם פרטי. היום נחגג כ"דידן נצח" — "שלנו ניצח" — חגיגה לכך שהתורה וספריה שייכים לכולם.'
    },
    '10-shevat': {
      title: 'י׳ בשבט — יום ההילולא של הרבי הריי״צ וקבלת הנשיאות',
      desc: 'ביום הזה בשנת ת״ש (1950) הסתלק רבי יוסף יצחק שניאורסון, "הרבי הריי"צ", האדמו"ר השישי של חב"ד. בדיוק שנה אחר כך, באותו תאריך בשנת תשי״א (1951), קיבל חתנו — רבי מנחם מנדל שניאורסון — את תפקיד הנשיאות, והפך לרבי השביעי של חב"ד.'
    },
    '22-shevat': {
      title: 'כ״ב בשבט — יום ההילולא של הרבנית חיה מושקא',
      desc: 'ביום הזה בשנת תשמ״ח (1988) הסתלקה הרבנית חיה מושקא שניאורסון, רעייתו של הרבי מליובאוויטש.'
    },
    '2-nisan': {
      title: 'ב׳ בניסן — יום ההילולא של הרבי הרש״ב',
      desc: 'ביום הזה בשנת תר״פ (1920) הסתלק רבי שלום דובער שניאורסון, "הרבי הרש"ב", האדמו"ר החמישי של חב"ד, בעיר רוסטוב שברוסיה. הוא היה מייסד ישיבת "תומכי תמימים" הראשונה, שהכשירה דורות של רבנים ושלוחים.'
    },
    '11-nisan': {
      title: 'י״א בניסן — יום הולדת הרבי',
      desc: 'ביום הזה בשנת תרס״ב (1902) נולד רבי מנחם מנדל שניאורסון, הרבי השביעי של חב"ד, שהנהיג את התנועה החסידית במשך יותר מארבעים שנה ושלח שליחים ללמד תורה בכל קצוות העולם.'
    },
    '13-nisan': {
      title: 'י״ג בניסן — יום ההילולא של הצמח צדק',
      desc: 'ביום הזה בשנת תרכ״ו (1866) הסתלק רבי מנחם מנדל שניאורסון, המכונה "הצמח צדק" על שם אחד מספריו, האדמו"ר השלישי של חב"ד ונכדו של אדמו"ר הזקן, שגידל אותו אחרי שאמו נפטרה כשהיה ילד קטן.'
    },
    '2-iyar': {
      title: 'ב׳ באייר — יום הולדת הרבי מהר״ש',
      desc: 'ביום הזה בשנת תקצ״ד (1834) נולד רבי שמואל שניאורסון, "הרבי מהר"ש", האדמו"ר הרביעי של חב"ד.'
    },
    '12-tamuz': {
      title: 'י״ב בתמוז — יום הולדת הרבי הריי״צ',
      desc: 'ביום הזה בשנת תר״מ (1880) נולד רבי יוסף יצחק שניאורסון, "הרבי הריי"צ", האדמו"ר השישי של חב"ד. יחד עם י״ג בתמוז הוא נחגג כ"חג הגאולה" — זכר לשחרורו מהכלא הסובייטי, שתהליכו התחיל באותו תאריך בשנת תרפ״ז (1927).',
      story: 'השלטונות הסובייטים אסרו את הרבי הריי"צ כי הוא המשיך ללמד תורה וליהודים בחשאי, למרות שזה היה אסור בחוק. הוא נחקר בקשיחות ואף נידון למוות, אבל לא פחד ולא ויתר. בזכות לחץ בינלאומי עצום נגזר דינו לגלות, ולבסוף שוחרר לגמרי — יום י"ג בתמוז.'
    },
    '13-tamuz': {
      title: 'י״ג בתמוז — יום שחרור הרבי הריי״צ',
      desc: 'ביום הזה בשנת תרפ״ז (1927) שוחרר סופית רבי יוסף יצחק שניאורסון מהכלא הסובייטי ומגזרת הגלות, אחרי שנאסר על הפצת תורה ויהדות ברוסיה הקומוניסטית. יחד עם י״ב בתמוז (יום הולדתו), שני הימים נחגגים כ"חג הגאולה".'
    },
    '3-tamuz': {
      title: 'ג׳ בתמוז — יום התקשרות לרבי',
      desc: 'ג׳ בתמוז הוא יום מיוחד של התקשרות לרבי מנחם מנדל שניאורסון, הרבי השביעי של חב"ד. ברחבי העולם מציינים חסידי חב"ד את היום בלימוד תורה מיוחד, בהתוועדויות, ובקבלת החלטות טובות — כדי להמשיך וליישם את מה שהרבי לימד וביקש מאיתנו.'
    },
    '18-elul': {
      title: 'י״ח באלול — יום הולדת הבעל שם טוב ואדמו"ר הזקן',
      desc: 'ביום הזה חוגגים שני ימי הולדת גדולים: רבי ישראל בעל שם טוב, מייסד תנועת החסידות (נולד בשנת תנ״ח, 1698), ורבי שניאור זלמן מליאדי, "אדמו"ר הזקן", מייסד חסידות חב"ד (נולד בשנת תק״ה, 1745) — בדיוק 47 שנה אחרי הבעש"ט.'
    },
    '29-elul': {
      title: 'כ״ט באלול — יום הולדת הצמח צדק',
      desc: 'ביום הזה בשנת תקמ״ט (1789) נולד רבי מנחם מנדל שניאורסון, "הצמח צדק", האדמו"ר השלישי של חב"ד.'
    },
    '13-tishri': {
      title: 'י״ג בתשרי — יום ההילולא של הרבי מהר״ש',
      desc: 'ביום הזה בשנת תרמ״ג (1882) הסתלק רבי שמואל שניאורסון, "הרבי מהר"ש", האדמו"ר הרביעי של חב"ד, בעיירה ליובאוויטש.'
    },
    '20-heshvan': {
      title: 'כ׳ בחשוון — יום הולדת הרבי הרש״ב',
      desc: 'ביום הזה בשנת תרכ״א (1860) נולד רבי שלום דובער שניאורסון, "הרבי הרש"ב", האדמו"ר החמישי של חב"ד, מייסד ישיבת "תומכי תמימים".'
    }
  };
  function getHebrewTodayKey(d){
    try{
      var parts = new Intl.DateTimeFormat('en-u-ca-hebrew', {day:'numeric', month:'numeric'}).formatToParts(d || new Date());
      var day, month;
      parts.forEach(function(p){
        if(p.type==='day') day = p.value;
        if(p.type==='month') month = p.value;
      });
      if(!day || !month) return null;
      return day + '-' + month.toLowerCase();
    }catch(e){ return null; }
  }
  function renderHomeChabadDate(){
    var el = document.getElementById('homeChabadDate');
    var entry = null;
    var key = getHebrewTodayKey();
    if(key) entry = CHABAD_DATES[key];
    if(!entry){ el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = '<b>📅 '+entry.title+'</b><br>'+entry.desc+(entry.story ? '<br><br><i>'+entry.story+'</i>' : '');
  }
  function renderHomePenalty(){
    var el = document.getElementById('homePenalty');
    var freeze = document.getElementById('homeFreeze');
    freeze.hidden = !freshFreeze;
    freeze.textContent = freshFreeze
      ? '🛡️ שומרי הרצף כיסו '+freshFreeze+' '+(freshFreeze === 1 ? 'יום לימוד שהתפספס.' : 'ימי לימוד שהתפספסו.')
      : '';
    if(freshPenalty){
      el.hidden = false;
      el.textContent = '😕 התגעגענו אליכם! ימי לימוד שלא כוסו: '+freshPenalty.missedDays+'.'+
        (freshPenalty.lostStreak ? ' הרצף התאפס.' : '')+(freshPenalty.penalty ? ' מטבעות שירדו: '+freshPenalty.penalty+'.' : '')+
        ' אפשר להתחיל רצף חדש היום!';
    } else {
      el.hidden = true;
    }
  }

  // ---------- badges (achievements) ----------
  var BADGES = [
    {id:'streak3', icon:'🔥', title:'להבה ראשונה', desc:'3 ימים ברצף', check:function(){ return meta.streak >= 3; }},
    {id:'streak7', icon:'🔥', title:'שבוע שלם', desc:'7 ימים ברצף', check:function(){ return meta.streak >= 7; }},
    {id:'streak14', icon:'🔥', title:'שבועיים ברצף', desc:'14 ימים ברצף', check:function(){ return meta.streak >= 14; }},
    {id:'streak30', icon:'🏆', title:'חודש של התמדה', desc:'30 ימים ברצף', check:function(){ return meta.streak >= 30; }},
    {id:'coins100', icon:'🪙', title:'אספן מתחיל', desc:'100 מטבעות שנאספו', check:function(){ return meta.coins >= 100; }},
    {id:'coins500', icon:'🪙', title:'אספן מנוסה', desc:'500 מטבעות שנאספו', check:function(){ return meta.coins >= 500; }},
    {id:'allStars', icon:'⭐', title:'מושלם!', desc:'3 כוכבים בכל יחידה שסיימתם עד כה', check:function(){
      var completed = Object.keys(progress).filter(function(k){ return progress[k] && progress[k].mastered; });
      if(completed.length < 5) return false;
      return completed.every(function(k){ return progress[k].stars === 3; });
    }}
  ];
  var freshBadges = [];
  function checkBadges(){
    var newlyUnlocked = [];
    BADGES.forEach(function(b){
      if(!meta.badges[b.id] && b.check()){
        meta.badges[b.id] = true;
        newlyUnlocked.push(b);
      }
    });
    if(newlyUnlocked.length){
      saveMeta();
      freshBadges = freshBadges.concat(newlyUnlocked);
    }
  }
  function renderHomeBadgeBanner(){
    var el = document.getElementById('homeBadge');
    if(freshBadges.length){
      el.hidden = false;
      el.innerHTML = freshBadges.map(function(b){ return '<b>'+b.icon+' תג חדש: '+b.title+'!</b> ('+b.desc+')'; }).join('<br>');
    } else {
      el.hidden = true;
    }
  }
  function renderBadgeList(){
    var list = document.getElementById('badgeList');
    list.innerHTML = '';
    BADGES.forEach(function(b){
      var unlocked = !!meta.badges[b.id];
      var row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = '<b>'+(unlocked ? b.icon : '🔒')+' '+b.title+'</b><span>'+b.desc+(unlocked ? ' · הושג! ✓' : ' · עדיין נעול')+'</span>';
      list.appendChild(row);
    });
  }
  function totalStars(){
    var t=0;
    Object.keys(progress).forEach(function(k){ t += (progress[k] && progress[k].stars) || 0; });
    return t;
  }
  // admin "open everything": a per-DEVICE manager mode (all profiles on this browser), switched on/off only through
  // the hidden address "?admin" plus the admin code — there is no button for learners
  var ADMIN_DEVICE_KEY = 'gemaraAdminDeviceV1';
  // two switches: (1) device-wide manager mode ("?admin"), (2) per-profile "open everything" with the admin code, from the map screen
  function adminDeviceOn(){ try{ return localStorage.getItem(ADMIN_DEVICE_KEY) === '1'; }catch(e){ return false; } }
  // profile named "מנהל": the open-all state lives only for the current session (the code is asked again next time)
  function isManagerProfile(){ var p = activeProfile(); return !!p && normalizeProfileName(p.name) === 'מנהל'; }
  function adminProfileOn(){
    try{
      if(isManagerProfile()) return sessionStorage.getItem(pKey('gemaraAdminOpenV1')) === '1';
      return localStorage.getItem(pKey('gemaraAdminOpenV1')) === '1';
    }catch(e){ return false; }
  }
  function adminOpenAll(){ return adminDeviceOn() || adminProfileOn(); }
  function setAdminDevice(on){
    try{ if(on) localStorage.setItem(ADMIN_DEVICE_KEY, '1'); else localStorage.removeItem(ADMIN_DEVICE_KEY); }catch(e){}
  }
  function setAdminProfile(on){
    try{
      var store = isManagerProfile() ? sessionStorage : localStorage;
      if(isManagerProfile()) localStorage.removeItem(pKey('gemaraAdminOpenV1'));
      if(on) store.setItem(pKey('gemaraAdminOpenV1'), '1'); else store.removeItem(pKey('gemaraAdminOpenV1'));
    }catch(e){}
  }
  function isUnlocked(idx){
    if(adminOpenAll()) return true;
    if(idx===0) return true;
    var self = activeUnits()[idx];
    if(self && !self.locked && progress[self.id] && progress[self.id].mastered) return true;
    var prev = activeUnits()[idx-1];
    if(prev.locked) return false;
    return !!(progress[prev.id] && progress[prev.id].mastered);
  }

  // ---------- nikud toggle ----------
  var nikudOn = true;
  try{ nikudOn = localStorage.getItem(pKey('gemaraNikud')) !== 'off'; }catch(e){}
  function stripNikud(s){ return (s||'').replace(/[֑-ׇ]/g,''); }
  // short fingerprint of a step (its Aramaic text): lets saved per-step data find its step again after steps are inserted into a sugya
  function stepFp(step){
    var t = stripNikud(step && step.text || '').replace(/[^א-ת]/g,'').slice(0, 48), h = 5381;
    for(var i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function stepsFps(sugya){ return (sugya.steps || []).map(stepFp).join(','); }
  // moves/removes entries of a map keyed 'sid#idx' whose stored fingerprint no longer matches the step at that index
  function relocateStepKeys(map){
    var changed = false;
    Object.keys(map).forEach(function(id){
      var e = map[id], k = id.lastIndexOf('#');
      if(!e || !e.h || k < 1) return;
      var sid = id.slice(0, k), idx = parseInt(id.slice(k + 1), 10), s = SUGYA_BY_ID[sid];
      if(!s || !Array.isArray(s.steps)) return;
      if(s.steps[idx] && stepFp(s.steps[idx]) === e.h) return;
      var j = -1;
      for(var n = 0; n < s.steps.length; n++){ if(stepFp(s.steps[n]) === e.h){ j = n; break; } }
      delete map[id]; changed = true;
      if(j >= 0 && !map[sid + '#' + j]) map[sid + '#' + j] = e;
    });
    return changed;
  }
  function sampleWords(pool, n){
    return shuffleArr(pool.slice()).slice(0, Math.min(n, pool.length));
  }
  // interleaving (Bjork): round-robins across source sugyot instead of pure random sampling,
  // so a review session deliberately mixes topics rather than letting nearby questions cluster by chance
  function sampleWordsInterleaved(pool, n){
    var groups = {};
    pool.forEach(function(w){
      var key = w.sugya || '_';
      (groups[key] = groups[key] || []).push(w);
    });
    var keys = shuffleArr(Object.keys(groups));
    keys.forEach(function(k){ groups[k] = shuffleArr(groups[k]); });
    var result = [];
    var active = keys.slice();
    while(result.length < n && active.length){
      var nextActive = [];
      for(var idx=0; idx<active.length && result.length<n; idx++){
        var k = active[idx];
        if(groups[k].length){
          result.push(groups[k].shift());
          if(groups[k].length) nextActive.push(k);
        }
      }
      active = nextActive;
    }
    return result;
  }
  function shuffleArr(a){
    for(var i=a.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=a[i]; a[i]=a[j]; a[j]=t; }
    return a;
  }
  function displayText(s){ return nikudOn ? s : stripNikud(s); }
  function renderNikudBtn(){
    document.getElementById('btnNikud').textContent = 'ניקוד: ' + (nikudOn ? 'מלא' : 'בלי');
  }
  function refreshVisibleGemaraText(){
    stopSpeaking();
    if(!document.getElementById('view-vocab').hidden && currentVocabDeck && currentVocabDeck.words[vocabOrder[vocabIdx]]){
      document.getElementById('vocabTerm').textContent = displayText(currentVocabDeck.words[vocabOrder[vocabIdx]].term);
    }
    if(!document.getElementById('view-lesson').hidden && currentLine){
      document.getElementById('lessonText').textContent = displayText(currentLine.text);
    }
    if(!document.getElementById('view-sugya').hidden && currentSugya && currentSugya.steps[sugyaIdx]){
      document.getElementById('sugyaText').textContent = displayText(currentSugya.steps[sugyaIdx].text);
    }
    if(!document.getElementById('view-dictionary').hidden){
      renderDictionary();
      if(!document.getElementById('dictFlashWrap').hidden && flashDeck[flashIdx]){
        document.getElementById('flashCardFront').textContent = displayText(flashDeck[flashIdx].term);
      }
    }
    if(currentView === 'daf') renderDafPage();
    if(currentView === 'sugya-flow') renderSugyaFlow();
  }
  document.getElementById('btnNikud').addEventListener('click', function(){
    nikudOn = !nikudOn;
    try{ localStorage.setItem(pKey('gemaraNikud'), nikudOn ? 'on' : 'off'); }catch(e){}
    renderNikudBtn();
    refreshVisibleGemaraText();
  });

  // ---------- browser read-aloud ----------
  var speechSupported = !!(window.speechSynthesis && window.SpeechSynthesisUtterance);
  var speechRun = null;
  function getVoicesSafe(){ try{ return speechSynthesis.getVoices() || []; }catch(e){ return []; } }
  function pickHebrewVoice(){
    var voices = getVoicesSafe().filter(function(v){ return /^(he|iw)(-|_|$)/i.test(v.lang||''); });
    return voices.find(function(v){ return v.localService; }) || voices[0] || null;
  }
  function renderSpeechRate(){
    var rate = localStorage.getItem(pKey('gemaraSpeechRate'));
    document.getElementById('speechRate').value = Object.hasOwn(speechRates,rate) ? rate : 'normal';
  }
  document.getElementById('speechRate').addEventListener('change',function(){
    stopSpeaking();
    try{ localStorage.setItem(pKey('gemaraSpeechRate'),this.value); }catch(e){}
  });
  function speechFeedback(text, inMenu){
    var status = document.getElementById(inMenu ? 'speechMenuStatus' : 'speechStatus');
    status.textContent = text;
    status.hidden = !text;
  }
  function stopSpeaking(){
    var run = speechRun;
    if(!run) return;
    speechRun = null;
    clearTimeout(run.timer);
    run.button.classList.remove('speaking');
    run.button.textContent = run.label;
    run.button.removeAttribute('aria-pressed');
    if(speechSupported){ try{ speechSynthesis.cancel(); }catch(e){} }
  }
  function failSpeech(run){
    stopSpeaking();
    speechFeedback('🔇 ההקראה אינה זמינה כרגע. בדקו שקול עברי מותקן במכשיר.', run.inMenu);
  }
  function speakNextChunk(run, plain){
    if(speechRun !== run) return;
    clearTimeout(run.timer);
    var chunk = run.queue[0];
    if(!chunk){ stopSpeaking(); return; }
    var utter = new SpeechSynthesisUtterance(plain ? plainSpeech(chunk) : chunk);
    utter.lang = 'he-IL';
    utter.rate = run.rate;
    if(run.voice) utter.voice = run.voice;
    run.utterance = utter;
    function current(){ return speechRun === run && run.utterance === utter; }
    function recover(){
      if(!current()) return;
      if(!plain && plainSpeech(chunk) !== chunk){
        run.utterance = null;
        speechSynthesis.cancel();
        speakNextChunk(run,true);
      } else { failSpeech(run); }
    }
    utter.onstart = function(){
      if(!current()) return;
      clearTimeout(run.timer);
      run.timer = setTimeout(recover, 30000);
    };
    utter.onend = function(){
      if(!current()) return;
      run.queue.shift();
      speakNextChunk(run,false);
    };
    utter.onerror = recover;
    run.timer = setTimeout(recover,4000);
    try{ speechSynthesis.speak(utter); }catch(e){ recover(); }
  }
  function speakText(text, btn, isTerm){
    if(speechRun && speechRun.button === btn){ stopSpeaking(); return; }
    stopSpeaking();
    var inMenu = btn.closest('dialog') !== null;
    speechFeedback('',inMenu);
    if(!speechSupported){
      speechFeedback('🔇 הדפדפן לא תומך בהקראה.',inMenu);
      return;
    }
    var queue = speechChunks(speechText(text,isTerm));
    if(!queue.length) return;
    var rate = speechRates[document.getElementById('speechRate').value] || speechRates.normal;
    var run = speechRun = {button:btn,label:btn.textContent,queue:queue,rate:rate,voice:pickHebrewVoice(),inMenu:inMenu};
    btn.classList.add('speaking');
    btn.setAttribute('aria-pressed','true');
    btn.textContent = '⏹ עצירה';
    try{ speechSynthesis.resume(); }catch(e){}
    speakNextChunk(run,false);
  }
  document.getElementById('btnSugyaSpeak').addEventListener('click', function(){ if(currentSugya) speakText(currentSugya.steps[sugyaIdx].text,this); });
  document.getElementById('btnLessonSpeak').addEventListener('click', function(){ if(currentLine) speakText(currentLine.text,this); });
  document.getElementById('btnVoicePreview').addEventListener('click',function(){ speakText('תָּא שְׁמַע. בּוֹאוּ וְנִלְמַד יַחַד.',this); });
  function addWordAudio(row,term,isTerm){
    var wrap = document.createElement('div');
    wrap.className = 'dictionary-audio';
    var button = document.createElement('button');
    button.className = 'btn-speak';
    button.type = 'button';
    button.textContent = '🔊 השמעה';
    button.setAttribute('aria-label','השמעת '+term);
    button.addEventListener('click',function(){ speakText(term,button,isTerm); });
    wrap.appendChild(button);
    var reading = isTerm && aramaicReading(term);
    if(reading){
      var hint = document.createElement('span');
      hint.className = 'pronunciation';
      hint.textContent = 'הגייה: '+reading[0]+' · ';
      var latin = document.createElement('bdi');
      latin.lang = 'en';
      latin.dir = 'ltr';
      latin.textContent = reading[1];
      hint.appendChild(latin);
      wrap.appendChild(hint);
    }
    row.appendChild(wrap);
  }

  // ---------- speech-to-text for writing prompts (Web Speech API, graceful fallback) ----------
  function attachSpeechInput(inputId){
    var el = document.getElementById(inputId);
    var Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if(!el) return;
    var wrap = document.createElement('div');
    wrap.className = 'speech-wrap';
    el.parentNode.insertBefore(wrap, el);
    wrap.appendChild(el);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dict-mic';
    btn.title = 'הכתבה קולית — לחצו ודברו בעברית';
    btn.setAttribute('aria-label','הכתבה קולית');
    btn.textContent = '🎤';
    wrap.appendChild(btn);
    if(!Ctor){
      btn.addEventListener('click', function(){
        speechFeedback('🎤 ההכתבה הקולית לא נתמכת בדפדפן הזה. אפשר גם להקיש על המיקרופון שבמקלדת הטלפון.');
      });
      return;
    }
    var recog = new Ctor();
    recog.lang = 'he-IL';
    recog.interimResults = false;
    recog.continuous = true;
    var listening = false;
    function off(){ listening = false; btn.classList.remove('listening'); btn.textContent = '🎤'; }
    recog.onstart = function(){ listening = true; btn.classList.add('listening'); btn.textContent = '⏹'; };
    recog.onend = off;
    recog.onerror = function(ev){
      off();
      if(ev.error === 'not-allowed' || ev.error === 'service-not-allowed')
        speechFeedback('🎤 אין הרשאה למיקרופון — אשרו מיקרופון בדפדפן.');
      else if(ev.error === 'network')
        speechFeedback('🎤 ההכתבה הקולית דורשת חיבור לאינטרנט.');
    };
    recog.onresult = function(e){
      var final = '';
      for(var i = e.resultIndex; i < e.results.length; i++)
        if(e.results[i].isFinal) final += e.results[i][0].transcript;
      if(!final) return;
      var cur = el.value;
      el.value = cur && !/\s$/.test(cur) ? cur + ' ' + final : cur + final;
      el.dispatchEvent(new Event('input', {bubbles:true}));
    };
    btn.addEventListener('click', function(){
      if(listening){ recog.stop(); return; }
      try{ recog.start(); }catch(e){}
    });
  }
  attachSpeechInput('lessonInput');
  attachSpeechInput('sugyaTranslateInput');
  attachSpeechInput('reflectInput');

  // ---------- difficulty mode: beginner/advanced are two ANCHOR points on a continuum; ----------
  // ---------- within each, meta.adaptiveLevel (0-100) drifts up/down with real performance ----------
  var difficultyMode = 'beginner';
  try{ difficultyMode = localStorage.getItem(pKey('gemaraDifficulty')) === 'advanced' ? 'advanced' : 'beginner'; }catch(e){}
  function anchorLevel(mode){ return mode === 'advanced' ? 80 : 20; }
  function currentAdaptiveLevel(){
    if(meta.adaptiveLevel === null || meta.adaptiveLevel === undefined){ meta.adaptiveLevel = anchorLevel(difficultyMode); }
    return meta.adaptiveLevel;
  }
  function adjustAdaptiveLevel(correct){
    var level = currentAdaptiveLevel();
    level += correct ? 8 : -12;
    level = Math.max(0, Math.min(100, level));
    meta.adaptiveLevel = level;
    saveMeta();
  }
  function renderDifficultyBtn(){
    document.getElementById('btnDifficulty').textContent = '🎯 רמה: ' + (difficultyMode === 'advanced' ? 'מתקדמים' : 'מתחילים');
  }
  function getDisplayChoices(step){
    if(!step.extraChoice) return step.choices;
    return currentAdaptiveLevel() >= 50 ? step.choices.concat([step.extraChoice]) : step.choices;
  }
  // display-only: strips the author-metadata parenthetical "(אין בסיס ...)" (and the space before it) from a choice string
  function cleanChoiceText(s){
    return (typeof s === 'string') ? s.replace(/\s*\(אין בסיס[^)]*\)/g, '').trim() : s;
  }
  // builds a shuffled array of {text, isCorrect} from raw choice strings + the correct index
  function buildShownChoices(rawList, correctIdx){
    return shuffleArr(rawList.map(function(t, i){ return {text: cleanChoiceText(t), isCorrect: i === correctIdx}; }));
  }
  function getShownChoices(step){ return buildShownChoices(getDisplayChoices(step), step.correct); }
  document.getElementById('btnDifficulty').addEventListener('click', function(){
    difficultyMode = difficultyMode === 'advanced' ? 'beginner' : 'advanced';
    try{ localStorage.setItem(pKey('gemaraDifficulty'), difficultyMode); }catch(e){}
    meta.adaptiveLevel = anchorLevel(difficultyMode);
    saveMeta();
    renderDifficultyBtn();
    if(!document.getElementById('view-sugya').hidden && currentSugya){
      renderSugyaStep();
    }
  });

  // ---------- wizard (onboarding guide) ----------
  var WIZARD_TIPS = {
    home:'ברוכים הבאים ל"לימוד הגמרא"! כאן תמיד תראו כמה התקדמתם. לחצו על "בוא נתחיל ללמוד" כדי לפתוח את מסלול הלימוד.',
    map:'זה מסלול הלימוד שלכם. יחידה עם מנעול 🔒 עדיין נעולה — היא תיפתח אחרי שתשלימו את היחידה שלפניה. לחצו על יחידה פתוחה כדי להתחיל בה.',
    vocab:'כאן לומדים מילים. תראו מילה, ותצטרכו לבחור את התשובה הנכונה מבין האפשרויות. אחרי שתענו, לחצו "הבא" כדי להמשיך למילה הבאה.',
    lesson:'כאן המשימה המרכזית: קראו את משפט הגמרא למעלה, ונסו לכתוב למטה, במילים שלכם, מה אתם חושבים שהוא אומר. לחצו "בדוק אותי" ותראו מה הבנתם נכון. נתקעתם? לחצו "רמז".',
    sugya:'כאן עוקבים אחרי ההיגיון של הגמרא עצמה. קראו את הטקסט ואת ההסבר, ואז בחרו את התשובה הנכונה לשאלת ההבנה. לחצו "המשך" כדי לעבור לשלב הבא.',
    court:'עכשיו אתם הדיינים! קראו את הסיפור, ולפי מה שלמדתם, בחרו מה אתם פוסקים שצריך לקרות במקרה הזה.',
    station:'שני המשחקים כאן בודקים את אותן מילים. אפשר לבחור באיזה להתחיל — אבל צריך לסיים את שניהם כדי שכפתור "המשך" ייפתח.',
    match:'לפני שניגשים לסוגיה, כדאי להכיר את המילים הקשות שבה. לחצו על מילה בארמית מימין, ואז על המשמעות המתאימה לה משמאל. אם טעיתם — נסו שוב.',
    memory:'עכשיו בואו נבדוק מה זכרתם: הפכו שני קלפים בכל לחיצה. אם הם זוג מתאים (מילה ומשמעות), הם יישארו גלויים. אם לא — הם יתהפכו שוב.',
    dictionary:'כאן אפשר לחפש ולהיזכר במשמעות של כל מילה שפגשתם בגמרא עד עכשיו, בסדר אלפביתי.',
    'rashi-primer':'כל אות כאן זהה לעברית הרגילה — רק הצורה שונה. אפשר לחזור ללוח הזה בכל רגע מתוך פינת רש"י.',
    rashi:'קראו את המשפט האמיתי מרש"י בכתב שלו, ואז הקלידו אותו באותיות רגילות. אחרי שתבדקו, תופיע שאלת הבנה על מה שרש"י אמר.',
    summary:'כל הכבוד על ההשלמה! לחצו על הכפתור כדי לחזור למסלול ולראות מה נפתח הלאה.'
  };
  var currentView = 'home';
  var seenTips = {};
  try{ seenTips = JSON.parse(localStorage.getItem(pKey('gemaraSeenTips'))||'{}'); }catch(e){}
  function markTipSeen(view){
    seenTips[view] = true;
    try{ localStorage.setItem(pKey('gemaraSeenTips'), JSON.stringify(seenTips)); }catch(e){}
  }
  function showWizardTip(view, force){
    var wizard = document.getElementById('wizard');
    if(!WIZARD_TIPS[view] || (!force && seenTips[view])){ wizard.hidden = true; return; }
    document.getElementById('wizardText').textContent = WIZARD_TIPS[view];
    wizard.hidden = false;
  }
  document.getElementById('btnWizardClose').addEventListener('click', function(){
    document.getElementById('wizard').hidden = true;
    markTipSeen(currentView);
  });
  document.getElementById('btnTip').addEventListener('click', function(){
    showWizardTip(currentView, true);
  });

  // ---------- normalize & check ----------
  function normalize(s){
    return (s||'')
      .replace(/[֑-ׇ]/g,'')
      .replace(/[׳״".,:;!?()\-–—]/g,' ')
      .replace(/\s+/g,' ')
      .trim();
  }
  function checkLine(line, answer){
    var norm = normalize(answer);
    var results = line.groups.map(function(g){
      var hit = g.syns.some(function(s){ return norm.indexOf(normalize(s)) !== -1; });
      return {label:g.label, hit:hit};
    });
    var hits = results.filter(function(r){return r.hit;}).length;
    var score = line.groups.length ? hits/line.groups.length : 0;
    return {results:results, score:score};
  }

  // ---------- view management ----------
  var studyMenu = document.getElementById('studyMenu');
  var menuButton = document.getElementById('btnMenu');
  menuButton.addEventListener('click',function(){
    stopSpeaking();
    speechFeedback('',true);
    studyMenu.showModal();
    menuButton.setAttribute('aria-expanded','true');
  });
  document.getElementById('btnCloseMenu').addEventListener('click',function(){ studyMenu.close(); });
  studyMenu.addEventListener('click',function(e){ if(e.target === studyMenu) studyMenu.close(); });
  studyMenu.addEventListener('close',function(){
    if(speechRun?.inMenu) stopSpeaking();
    menuButton.setAttribute('aria-expanded','false');
  });
  ['btnTip','btnDict','btnAramDict','btnBadges'].forEach(function(id){
    document.getElementById(id).addEventListener('click',function(){ studyMenu.close(); });
  });
  var views = ['welcome','home','map','vocab','lesson','sugya','court','station','match','memory','memoryreview','memoryquiz','dictionary','arampedia','rashi-primer','rashi','wordrecap','summary','badges','rules','stories','story-detail','parentquiz','profiles','sages','sage-detail','certificate','reels','reel-detail','mysteries','mystery-detail','overview','quickcheck','reflect','notebook','hardwords','why','prerefresh','shop','parent-lock','parent-dashboard','daf','sugya-flow','toolbox','rolereview','missreview','sugya-tools','daf-full','sugya-intro','sugya-insight','sugya-build'];
  function show(view){
    if((view === 'parent-dashboard' || view === 'parentquiz') && !parentUnlocked){ openParentLock(false); return; }
    if(parentUnlocked && ['parent-dashboard','parent-lock','parentquiz'].indexOf(view) === -1) clearParentAccess();
    if(view === 'home'){
      touchDailyActivity();
      renderTop();
      renderHomePenalty();
    }
    stopSpeaking();
    if(studyMenu.open) studyMenu.close();
    speechFeedback('',false);
    if(currentView==='summary' && view!=='summary'){ document.getElementById('summaryModern').hidden = true; var _h = document.getElementById('summaryHalacha'); if(_h) _h.hidden = true; document.getElementById('summaryChassidic').hidden = true; document.getElementById('btnToggleChassidicRow').hidden = true; }
    if(view==='summary'){ saveLastRecap(); renderHomeRecap(); renderSummaryCompetency(); renderSummaryNext(); }
    views.forEach(function(v){
      document.getElementById('view-'+v).hidden = (v!==view);
    });
    currentView = view;
    refreshAdminNav();
    contentNotice('');
    if(view === 'map'){ chapterPickerOpen = false; renderMap(); loadMapChapter(); }
    window.scrollTo(0,0);
    if(view === 'map') scrollMapToResume();
    showWizardTip(view, false);
  }

  // ---------- "story so far" recap on the home screen ----------
  var LAST_RECAP_KEY = pKey('gemaraLastRecap');
  function saveLastRecap(){
    try{
      var title = document.getElementById('summaryTitle').textContent;
      var text = document.getElementById('summaryText').textContent;
      if(!title && !text) return;
      localStorage.setItem(LAST_RECAP_KEY, JSON.stringify({title:title, text:text}));
    }catch(e){}
  }
  function renderHomeRecap(){
    var el = document.getElementById('homeRecap');
    var raw = null;
    try{ raw = JSON.parse(localStorage.getItem(LAST_RECAP_KEY)||'null'); }catch(e){}
    if(raw && raw.title){
      el.hidden = false;
      el.textContent = '📖 הסיפור עד כה: '+raw.title+' — '+raw.text;
    } else {
      el.hidden = true;
    }
  }

  function daysBetween(a, b){
    var da = new Date(a+'T00:00:00'), db2 = new Date(b+'T00:00:00');
    return Math.round((db2-da)/86400000);
  }
  function renderWeeklySummary(){
    var el = document.getElementById('homeWeekly');
    if(!el) return;
    var today = todayStr();
    var daysSinceShown = meta.lastWeeklySummaryDate ? daysBetween(meta.lastWeeklySummaryDate, today) : 999;
    if(daysSinceShown > 0 && daysSinceShown < 7){ el.hidden = true; return; }
    var log = meta.activeDatesLog || [];
    var weekStart = dateStr(addDays(new Date(), -6));
    var activeInWindow = log.filter(function(d){ return d >= weekStart && d <= today; });
    if(activeInWindow.length === 0){ el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = '<b>📊 סיכום שבועי להורים:</b> בשבוע האחרון היו '+activeInWindow.length+' ימי תרגול מתוך 7, עם רצף נוכחי של 🔥 '+meta.streak+' ימים ו-🪙 '+meta.coins+' מטבעות סה״כ.';
    meta.lastWeeklySummaryDate = today;
    saveMeta();
  }
  function renderTop(){
    checkBadges();
    renderHomeBadgeBanner();
    document.getElementById('profileNameLabel').textContent = activeProfile().name;
    document.getElementById('profileAvatar').textContent = profileAvatar(activeProfile());
    document.getElementById('starCount').textContent = totalStars();
    document.getElementById('coinCount').textContent = meta.coins;
    document.getElementById('streakCount').textContent = meta.streak;
    renderBrandMark();
    var openUnits = activeUnits().filter(function(u){return !u.locked;});
    var doneCount = openUnits.filter(function(u){return progress[u.id] && progress[u.id].mastered;}).length;
    var pct = openUnits.length ? Math.round(100*doneCount/openUnits.length) : 0;
    document.getElementById('progressFill').style.width = pct + '%';
    document.getElementById('progressLabel').textContent = doneCount + '/' + openUnits.length;
    renderHomeStats(doneCount, openUnits.length);
  }
  function renderHomeStats(doneCount, totalCount){
    var el = document.getElementById('homeStats');
    var target = currentStudyTarget();
    var started = target?.saved || doneCount;
    document.getElementById('homeHeading').textContent = 'שלום, '+activeProfile().name+'!';
    document.getElementById('homeResumeLabel').textContent = !target ? 'למסלול הלימוד ולפרקים ←' :
      (started ? 'המשך בדיוק מאיפה שעצרת ←' : 'בואו נתחיל ללמוד ←');
    var title = target ? target.unit.title || 'פרק '+activeChapter().title : 'סיימתם את היחידות בפרק הזה';
    var step = target?.saved?.stage === 'sugya' ? target.saved.step : null;
    if(Number.isInteger(step)) title += ' · שלב '+(step+1);
    document.getElementById('homeResumeTitle').textContent = title;
    if(doneCount > 0){
      el.hidden = false;
      el.textContent = 'השלמת '+doneCount+' מתוך '+totalCount+' יחידות · ⭐ '+totalStars()+' כוכבים';
      renderHomeRecap();
    } else {
      el.hidden = true;
      document.getElementById('homeRecap').hidden = true;
    }
    renderHomeChallengeButtons();
    document.getElementById('homeDafStatus').textContent = 'פרק '+activeChapter().title+' · '+chapterStudyText();
    renderWeeklySummary();
    renderHomeFact();
    renderHomeChabadDate();
  }
  function renderHomeChallengeButtons(){
    var pool = learnedTermIndex();
    renderHomeSrs(pool);
    tbRsrsRenderHome();
    tbMissRenderHome();
    var dailyBtn = document.getElementById('btnDailyChallenge');
    var status = document.getElementById('homeChallengeStatus');
    document.getElementById('btnRandomQuiz').disabled = pool.length < 4;
    if(meta.dailyChallengeDate === todayStr()){
      status.textContent = '✓ אתגר היום הושלם';
      dailyBtn.disabled = true;
    } else if(pool.length < 4){
      status.textContent = 'האתגר ייפתח אחרי שתלמדו ארבע מילים.';
      dailyBtn.disabled = true;
    } else {
      status.textContent = '5 שאלות קצרות על מילים שכבר למדתם.';
      dailyBtn.disabled = false;
    }
  }

  function renderMap(){
    refreshAdminOpenButton();
    renderChapterSwitcher();
    document.getElementById('mapChapterTitle').textContent = chapterFull(activeChapter());
    var list = document.getElementById('unitList');
    list.innerHTML = '';
    if(!chapterData.has(activeChapterId)) return;
    var resumeId = mapResumeId();
    // exact Gemara page(s) next to each sugya number in the map
    var groupDaf = {};
    activeUnits().forEach(function(u){
      var sg = SUGYA_BY_ID[u.id];
      if(!sg || groupDaf[u.group]) return;
      var d = sg.source || tbSugyaDaf(sg) || '';
      d = d.replace(/^בבא מציעא,\s*/, '').replace(/\s*—\s*/, ' – ');
      if(d) groupDaf[u.group] = d;
    });
    var lastGroup = null;
    activeUnits().forEach(function(u, idx){
      if(u.group !== lastGroup){
        lastGroup = u.group;
        var h = document.createElement('div');
        h.className = 'unit-group-label';
        h.textContent = u.group + (groupDaf[u.group] ? ' · ' + groupDaf[u.group] : '');
        list.appendChild(h);
      }
      var unlocked = isUnlocked(idx) && !u.locked;
      var p = progress[u.id] || {};
      var el = document.createElement('button');
      el.className = 'unit' + (u.id === resumeId ? ' unit-resume' : '');
      el.setAttribute('dir','rtl');
      el.setAttribute('data-unit-id', u.id);
      if(!unlocked) el.setAttribute('disabled','disabled');
      var statusText = u.locked ? 'בקרוב' : (p.mastered ? 'הושלם ✓' : (unlocked ? 'פתוח ללימוד' : 'נעול'));
      el.innerHTML =
        '<div class="icon">'+(unlocked ? u.icon : '🔒')+'</div>'+
        '<div class="meta"><b>'+u.title+'</b><span>'+u.sub+' · '+statusText+'</span></div>'+
        '<div class="badge">'+(p.stars? ('⭐ '+p.stars) : (u.id === resumeId ? '▶ כאן' : ''))+'</div>';
      if(unlocked){
        el.addEventListener('click', function(){ openUnit(u.id); });
      }
      list.appendChild(el);
    });
  }

  // ---------- pre-content refresher (brief, skippable retrieval of the PREVIOUS sugya, woven into the main path) ----------
  function findPreviousMasteredSugyaId(beforeId){
    var units = activeUnits();
    var idx = -1;
    for(var i=0;i<units.length;i++){ if(units[i].id === beforeId){ idx = i; break; } }
    if(idx < 0) return null;
    for(var j=idx-1; j>=0; j--){
      var uid = units[j].id;
      if(/^([a-z]+_)?sugya\d+$/.test(uid) && progress[uid] && progress[uid].mastered){ return uid; }
    }
    return null;
  }
  var prOnDone = null, prStep = null, prAnswered = false, prShown = [];
  function startPrerefresh(prevSugyaId, onDone){
    var data = SUGYA_BY_ID[prevSugyaId];
    if(!data || !data.steps || !data.steps.length){ onDone(); return; }
    prOnDone = onDone;
    prAnswered = false;
    prStep = data.steps[Math.floor(Math.random()*data.steps.length)];
    document.getElementById('prText').textContent = displayText(prStep.text);
    document.getElementById('prQuestion').textContent = prStep.question;
    document.getElementById('prBanner').hidden = true;
    document.getElementById('btnPrNext').hidden = true;
    var box = document.getElementById('prChoices');
    box.innerHTML = '';
    prShown = getShownChoices(prStep);
    prShown.forEach(function(ch, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = ch.text;
      b.addEventListener('click', function(){ answerPrerefresh(i, box); });
      box.appendChild(b);
    });
    show('prerefresh');
  }
  function answerPrerefresh(i, box){
    if(prAnswered) return;
    prAnswered = true;
    var correct = !!prShown[i].isCorrect;
    adjustAdaptiveLevel(correct);
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(prShown[idx].isCorrect) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    var banner = document.getElementById('prBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (correct ? 'great' : 'retry');
    banner.textContent = correct ? '✓ זוכרים מצוין!' : ('התשובה: "'+cleanChoiceText(prStep.choices[prStep.correct])+'"');
    document.getElementById('btnPrNext').hidden = false;
  }
  function finishPrerefresh(){
    var cb = prOnDone; prOnDone = null;
    if(cb) cb();
  }
  document.getElementById('btnPrNext').addEventListener('click', finishPrerefresh);
  document.getElementById('btnPrSkip').addEventListener('click', finishPrerefresh);

  function openUnit(id,saved){
    rememberLastUnit(id);
    if(!saved){ var bm = readStudyBookmark(); if(bm && bm.id === id && bm.chapter === activeChapterId) saved = bm; } // coming back from the map: resume exactly where the learner stopped
    if(saved?.id !== id) saved = null;
    if(SUGYA_BY_ID[id] || Object.hasOwn(chapterData.get(activeChapterId).beitDin,id)){
      var from = currentView, chapter = activeChapterId;
      loadAramaic().catch(function(){}).then(function(){
        if(from === currentView && chapter === activeChapterId) openLoadedUnit(id,saved);
      });
      return;
    }
    openLoadedUnit(id,saved);
  }
  function openLoadedUnit(id,saved){
    if(!saved) saveStudyBookmark(id);
    if(!saved && /^([a-z]+_)?sugya\d+$/.test(id)){
      var prevId = findPreviousMasteredSugyaId(id);
      if(prevId){
        startPrerefresh(prevId, function(){ openUnitActual(id); });
        return;
      }
    }
    openUnitActual(id,saved);
  }
  function openUnitActual(id,saved){
    var data = chapterData.get(activeChapterId);
    var sugya = data.sugyas[id];
    var extra = data.extras[id];
    if(sugya){
      if(saved?.stage === 'sugya' || saved?.stage === 'rashi' || saved?.stage === 'recap' || saved?.stage === 'flow'){
        startSugya(sugya,saved);
        if(saved.stage === 'rashi') startRashiCorner(sugya,afterSugyaContent);
        else if(saved.stage === 'recap') afterSugyaContent();
        else if(saved.stage === 'flow') startSugyaFlow(sugya);
        else show('sugya');
      } else {
        var goStation = function(){ openStation(sugya.wordBank,function(){ startSugya(sugya); show('sugya'); },{id:id,match:saved?.match,memory:saved?.memory}); };
        if(saved) goStation(); else startSugyaIntro(sugya, goStation);
      }
      return;
    }
    if(id === 'vocab'){ startVocab(data.vocab); show('vocab'); return; }
    if(id==='vocab2'){
      openStation(sampleWords(DICTIONARY, 20), function(){
        dbSaveItem('vocab2', {mastered:true, stars:3, bestScore:1});
        document.getElementById('summaryTitle').textContent = 'סיימת את התחנה!';
        document.getElementById('summaryText').textContent = 'עברת משחק התאמה וזיכרון על מדגם רחב מכל מה שלמדת עד כה.';
        show('summary');
      });
      return;
    }
    if(Object.hasOwn(data.beitDin,id)){ startBeitDinStation(data.pool,id,data.beitDin[id]); return; }
    if(extra && extra.type === 'checkpoint'){ startCheckpoint(id,extra.ids,extra.n); return; }
    if(extra && extra.type === 'review'){ startWordReviewCheckpoint(id,extra.ids); return; }
    if(extra && extra.type === 'complete'){
      dbSaveItem(id,{mastered:true,stars:3,bestScore:1});
      document.getElementById('summaryTitle').textContent = extra.title;
      document.getElementById('summaryText').textContent = extra.text;
      show('summary');
      return;
    }
    var line = mishnaById.get(id);
    if(line){
      startLesson(line);
      if(typeof saved?.draft === 'string') document.getElementById('lessonInput').value = saved.draft;
      show('lesson');
    }
  }

  // ---------- vocab game ----------
  var currentVocabDeck = null, vocabIdx = 0, vocabCorrect = 0, vocabOrder = [], vocabStepState = [], vocabCurrentChoices = null;
  function startVocab(deck){
    currentVocabDeck = deck;
    vocabOrder = deck.words.map(function(_,i){return i;});
    for(var i=vocabOrder.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=vocabOrder[i]; vocabOrder[i]=vocabOrder[j]; vocabOrder[j]=t; }
    vocabIdx = 0; vocabCorrect = 0;
    vocabStepState = deck.words.map(function(){ return null; });
    renderVocab();
  }
  function renderVocab(){
    var words = currentVocabDeck.words;
    var dots = document.getElementById('vocabDots');
    dots.innerHTML = '';
    words.forEach(function(_,i){
      var s = document.createElement('span');
      if(i < vocabIdx) s.className='done'; else if(i===vocabIdx) s.className='active';
      dots.appendChild(s);
    });
    if(vocabIdx >= words.length){
      finishVocab();
      return;
    }
    var word = words[vocabOrder[vocabIdx]];
    var state = vocabStepState[vocabIdx];
    document.getElementById('vocabTerm').textContent = displayText(word.term);
    document.getElementById('btnVocabPrev').hidden = vocabIdx === 0;
    document.getElementById('vocabBanner').hidden = true;
    document.getElementById('btnVocabNext').hidden = true;
    document.getElementById('btnVocabSkip').hidden = false;
    var choices;
    if(state){
      choices = state.choicesUsed;
    } else {
      var distractors = words.filter(function(w){return w.term!==word.term;})
        .map(function(w){return w.meaning;});
      for(var i=distractors.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=distractors[i]; distractors[i]=distractors[j]; distractors[j]=t; }
      choices = [word.meaning].concat(distractors.slice(0,3));
      for(var i=choices.length-1;i>0;i--){ var j=Math.floor(Math.random()*(i+1)); var t=choices[i]; choices[i]=choices[j]; choices[j]=t; }
    }
    vocabCurrentChoices = choices;
    var box = document.getElementById('vocabChoices');
    box.innerHTML = '';
    choices.forEach(function(meaning){
      var b = document.createElement('button');
      b.className='choice'; b.textContent = meaning;
      b.addEventListener('click', function(){ answerVocab(word, meaning, box); });
      box.appendChild(b);
    });
    if(state){
      reviewVocabState(word, state, box);
    }
  }
  function reviewVocabState(word, state, box){
    Array.prototype.forEach.call(box.children, function(btn){
      btn.disabled = true;
      if(btn.textContent === word.meaning) btn.classList.add('correct');
      else if(state.chosen != null && btn.textContent === state.chosen) btn.classList.add('wrong');
    });
    var banner = document.getElementById('vocabBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (state.correct ? 'great' : (state.skipped ? 'good' : 'retry'));
    banner.textContent = state.correct ? state.bannerText : (state.skipped ? ('דילגתם על השאלה הזו — התשובה הייתה: "'+word.meaning+'"') : ('לא בדיוק — המשמעות הנכונה היא: "'+word.meaning+'"'));
    document.getElementById('btnVocabSkip').hidden = true;
    document.getElementById('btnVocabNext').hidden = false;
  }
  function answerVocab(word, chosen, box){
    if(vocabStepState[vocabIdx]) return;
    var correct = chosen === word.meaning;
    var bannerText = correct ? pick(GREAT) : null;
    vocabStepState[vocabIdx] = {chosen:chosen, correct:correct, choicesUsed:vocabCurrentChoices, bannerText:bannerText};
    if(correct) vocabCorrect++;
    reviewVocabState(word, vocabStepState[vocabIdx], box);
  }
  document.getElementById('btnVocabNext').addEventListener('click', function(){
    vocabIdx++;
    renderVocab();
  });
  document.getElementById('btnVocabPrev').addEventListener('click', function(){
    if(vocabIdx > 0){ vocabIdx--; renderVocab(); }
  });
  document.getElementById('btnVocabSkip').addEventListener('click', function(){
    if(vocabStepState[vocabIdx]) return;
    var words = currentVocabDeck.words;
    var word = words[vocabOrder[vocabIdx]];
    var box = document.getElementById('vocabChoices');
    vocabStepState[vocabIdx] = {chosen:null, correct:false, choicesUsed:vocabCurrentChoices, skipped:true};
    reviewVocabState(word, vocabStepState[vocabIdx], box);
  });
  function finishVocab(){
    var total = currentVocabDeck.words.length;
    var ratio = vocabCorrect/total;
    var stars = ratio >= 0.85 ? 3 : (ratio >= 0.6 ? 2 : 1);
    if(currentVocabDeck.mode === 'daily'){ finishDailyChallenge(vocabCorrect, total); return; }
    if(currentVocabDeck.mode === 'random'){ finishRandomQuiz(vocabCorrect, total); return; }
    dbSaveItem(currentVocabDeck.id, {mastered:true, stars:stars, bestScore: ratio});
    document.getElementById('summaryTitle').textContent = 'סיימת את אוצר המילים!';
    if(currentVocabDeck.id === 'vocab'){
      document.getElementById('summaryText').textContent = 'ענית נכון על '+vocabCorrect+' מתוך '+total+' מילים מהמשנה שכבר למדת. זה חיזוק יפה לפני שממשיכים!';
    } else {
      document.getElementById('summaryText').textContent = 'ענית נכון על '+vocabCorrect+' מתוך '+total+' מילות מפתח מכל מה שלמדת עד עכשיו. ככה זוכרים לטווח ארוך!';
    }
    show('summary');
  }
  function finishDailyChallenge(correct, total){
    logActiveDay();
    meta.dailyChallengeDate = todayStr();
    meta.coins += 20;
    saveMeta();
    renderTop();
    document.getElementById('summaryTitle').textContent = 'סיימת את אתגר היום! 🎯';
    document.getElementById('summaryText').textContent = 'ענית נכון על '+correct+' מתוך '+total+' שאלות חזרה על מילים שכבר למדת. קיבלת 20 מטבעות בונוס, וגם שמרת על הרצף שלך להיום!';
    show('summary');
  }
  function finishRandomQuiz(correct, total){
    logActiveDay();
    saveMeta();
    document.getElementById('summaryTitle').textContent = 'סיימת בוחן חזרה!';
    document.getElementById('summaryText').textContent = 'ענית נכון על '+correct+' מתוך '+total+'. את הבוחן הזה אפשר לשחק כמה פעמים שרוצים — זה עוזר לזכור לטווח ארוך.';
    show('summary');
  }
  document.getElementById('btnVocabExit').addEventListener('click', function(){
    var toHome = currentVocabDeck && (currentVocabDeck.mode === 'daily' || currentVocabDeck.mode === 'random');
    show(toHome ? 'home' : 'map');
  });

  document.getElementById('btnDailyChallenge').addEventListener('click', function(){
    if(meta.dailyChallengeDate === todayStr()) return;
    withContent(this,loadReviewContent,function(){
      var pool = learnedDictionary();
      if(pool.length < 4) return;
      startVocab({id:'dailyChallenge', mode:'daily', words:sampleWordsInterleaved(pool,Math.min(5,pool.length))});
      show('vocab');
    });
  });
  document.getElementById('btnRandomQuiz').addEventListener('click', function(){
    withContent(this,loadReviewContent,function(){
      var pool = learnedDictionary();
      if(pool.length < 4) return;
      startVocab({id:'randomQuiz', mode:'random', words:sampleWordsInterleaved(pool,Math.min(10,pool.length))});
      show('vocab');
    });
  });

  // ---------- lesson (mishna translation) ----------
  var currentLine = null, lessonAttempts = 0;
  // guiding question before the learner works on a text: "do you recognize all the Aramaic words?" - if not, the words are translated for them
  function mountWordHelp(box, text, isMishna){
    box.innerHTML = '';
    if(!text){ box.hidden = true; return; }
    box.hidden = false;
    var q = document.createElement('p'); q.className = 'word-help-q'; q.textContent = isMishna ? '🤔 האם אתם מזהים את כל המילים במשנה הזאת?' : '🤔 האם אתם מזהים את כל המילים בארמית בקטע הזה?';
    var row = document.createElement('div'); row.className = 'btn-row';
    var yes = document.createElement('button'); yes.type = 'button'; yes.className = 'btn btn-ghost btn-small'; yes.textContent = '✅ כן, אני מזהה';
    var no = document.createElement('button'); no.type = 'button'; no.className = 'btn btn-ghost btn-small'; no.textContent = '❓ לא, תסבירו לי את המילים';
    var out = document.createElement('div'); out.className = 'word-help-out';
    yes.addEventListener('click', function(){ out.innerHTML = ''; var m = document.createElement('p'); m.className = 'banner great'; m.textContent = 'מצוין! אם תיתקעו באמצע, אפשר לחזור ולבקש את המילים.'; out.appendChild(m); });
    no.addEventListener('click', function(){
      out.innerHTML = '';
      var words = wordsInStepText({text:text});
      if(!words.length){ var m = document.createElement('p'); m.className = 'banner good'; m.textContent = 'לא מצאנו כאן מילים קשות במיוחד. נסו לקרוא לאט, מילה אחר מילה, ולהיעזר בהשמעה 🔊.'; out.appendChild(m); return; }
      var t = document.createElement('p'); t.className = 'lede'; t.innerHTML = '<b>📖 המילים בקטע ומשמעותן:</b>'; out.appendChild(t);
      var list = document.createElement('div'); list.className = 'dict-list word-help-list';
      words.forEach(function(w){
        var r = document.createElement('div'); r.className = 'dict-item';
        var b = document.createElement('b'); b.textContent = displayText(w.term);
        var sp = document.createElement('span'); sp.textContent = w.meaning;
        r.appendChild(b); r.appendChild(sp); list.appendChild(r);
      });
      out.appendChild(list);
    });
    row.appendChild(yes); row.appendChild(no);
    box.appendChild(q); box.appendChild(row); box.appendChild(out);
  }
  function startLesson(line){
    stopSpeaking();
    currentLine = line; lessonAttempts = 0;
    document.getElementById('lessonEyebrow').textContent = line.title;
    document.getElementById('lessonTitle').textContent = 'תרגם את המשפט במילים שלך';
    document.getElementById('lessonText').textContent = displayText(line.text);
    document.getElementById('lessonSource').textContent = line.source || (activeChapter().range + ' — ' + chapterFull(activeChapter()));
    document.getElementById('lessonInput').value = '';
    mountWordHelp(document.getElementById('lessonWordHelp'), line.text, true);
    document.getElementById('lessonBanner').hidden = true;
    document.getElementById('lessonChecklist').hidden = true;
    document.getElementById('modelAnswer').hidden = true;
    document.getElementById('mishnaSummaryBox').hidden = true;
    document.getElementById('mishnaRashiBox').hidden = true;
    document.getElementById('lessonNextRow').hidden = true;
    document.getElementById('btnCheck').disabled = false;
  }
  // after the learner's own translation: the mishna summary + Rashi on the mishna (content: mishnas[].summary / .rashi)
  function renderMishnaExtras(line){
    var sumBox = document.getElementById('mishnaSummaryBox'), rBox = document.getElementById('mishnaRashiBox');
    sumBox.hidden = true; rBox.hidden = true;
    sumBox.textContent = ''; rBox.textContent = '';
    if(line.summary){
      var h = document.createElement('b'); h.textContent = '📝 סיכום המשנה';
      var p = document.createElement('p'); p.textContent = line.summary;
      sumBox.appendChild(h); sumBox.appendChild(p); sumBox.hidden = false;
    }
    if(line.rashi && line.rashi.length){
      var rh = document.createElement('b'); rh.textContent = '📖 רש״י על המשנה';
      rBox.appendChild(rh);
      line.rashi.forEach(function(r){
        var card = document.createElement('div'); card.className = 'mishna-rashi-item';
        var t = document.createElement('div'); t.className = 'rashi-script';
        var dh = document.createElement('b'); dh.textContent = r.dh + ' — ';
        t.appendChild(dh); t.appendChild(document.createTextNode(r.text));
        var e = document.createElement('p'); e.className = 'mishna-rashi-explain'; e.textContent = r.explain;
        var src = document.createElement('div'); src.className = 'mishna-rashi-src'; src.textContent = r.source;
        card.appendChild(t); card.appendChild(e); card.appendChild(src);
        rBox.appendChild(card);
      });
      rBox.hidden = false;
    }
  }
  document.getElementById('lessonInput').addEventListener('input',function(){
    if(currentLine) saveStudyBookmark(currentLine.id,{draft:this.value});
  });
  document.getElementById('btnHint').addEventListener('click', function(){
    var banner = document.getElementById('lessonBanner');
    banner.hidden = false;
    banner.className = 'banner good';
    banner.textContent = '💡 ' + currentLine.hint;
  });
  document.getElementById('btnCheck').addEventListener('click', function(){
    var answer = document.getElementById('lessonInput').value.trim();
    if(!answer) return;
    lessonAttempts++;
    var r = checkLine(currentLine, answer);
    var list = document.getElementById('lessonChecklist');
    list.hidden = false;
    list.innerHTML = '';
    r.results.forEach(function(item){
      var d = document.createElement('div');
      d.className = 'chk-item ' + (item.hit?'hit':'miss');
      d.innerHTML = '<span class="dot">'+(item.hit?'✓':'•')+'</span><span>'+item.label+'</span>';
      list.appendChild(d);
    });
    var banner = document.getElementById('lessonBanner');
    banner.hidden = false;
    var showModel = r.score >= 0.75 || lessonAttempts >= 2;
    if(r.score >= 0.75){
      banner.className = 'banner great'; banner.textContent = '🌟 ' + pick(GREAT);
    } else if(r.score >= 0.45){
      banner.className = 'banner good'; banner.textContent = pick(GOOD);
    } else {
      banner.className = 'banner retry'; banner.textContent = pick(RETRY) + (lessonAttempts<2 ? ' נסה לנסח שוב, או בקש רמז.' : '');
    }
    if(showModel){
      var m = document.getElementById('modelAnswer');
      m.hidden = false;
      m.innerHTML = '<b>ככה אפשר לתרגם את זה:</b><br>' + currentLine.modelAnswer;
      renderMishnaExtras(currentLine);
      var stars = r.score >= 0.85 ? 3 : (r.score >= 0.6 ? 2 : 1);
      dbSaveItem(currentLine.id, {mastered: r.score>=0.45 || lessonAttempts>=2, stars: stars, bestScore: Math.max(r.score, (progress[currentLine.id]||{}).bestScore||0), attempts: ((progress[currentLine.id]||{}).attempts||0)+1});
      document.getElementById('lessonNextRow').hidden = false;
      document.getElementById('btnCheck').disabled = true;
    }
  });
  document.getElementById('btnLessonNext').addEventListener('click', function(){
    if(currentLine.mishnaSummary){
      document.getElementById('summaryTitle').textContent = currentLine.mishnaSummary.title;
      document.getElementById('summaryText').textContent = currentLine.mishnaSummary.text;
      show('summary');
      return;
    }
    show('map');
  });
  document.getElementById('btnLessonExit').addEventListener('click', function(){ show('map'); });

  // ---------- sugya (guided Gemara question & answer) ----------
  var currentSugya = null, sugyaIdx = 0, sugyaCorrectCount = 0, sugyaAnswered = false, sugyaStepState = [], sugyaShownByIdx = [];
  var sugyaCurrentTranslation = '', sugyaMissedWords = [];

  // ---------- ungraded self-translation word-check (heuristic, never graded strictly) ----------
  var HEBREW_STOPWORDS = ['של','על','אל','עם','כי','כך','הוא','היא','הם','הן','לא','גם','או','את','זה','זו','אלו','אלה','כל','מה','מי','איך','למה','יש','אין','רק','עוד','כבר','אם','זאת','הזה','הזו','אותו','אותה','שלו','שלה','היה','יהיה'];
  function isNameMeaning(meaning){
    return meaning.indexOf('שם של חכם') !== -1 || meaning.indexOf('שם בעל') !== -1;
  }
  function meaningTokens(meaning){
    return normalize(meaning)
      .split(/[ ,/]+/)
      .filter(function(t){ return t.length>=2 && HEBREW_STOPWORDS.indexOf(t)===-1; });
  }
  function hasWholeWord(text, bareWord){
    if(!bareWord) return false;
    var esc = bareWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re = new RegExp('(^|[^א-ת])' + esc + '([^א-ת]|$)');
    return re.test(text);
  }
  function wordsInStepText(step){
    var fromDict = DICTIONARY.filter(function(w){ return step.text.indexOf(w.term) !== -1; });
    var seen = {};
    fromDict.forEach(function(w){ seen[aramKey(w.term)] = true; });
    var bareText = stripNikud(step.text);
    var fromAram = ARAM_WORDS.filter(function(w){
      if(seen[w.term]) return false;
      var hit = hasWholeWord(bareText, w.term);
      if(hit) seen[w.term] = true;
      return hit;
    }).map(function(w){ return {term:w.term, meaning:w.meaning}; });
    return fromDict.concat(fromAram);
  }
  function checkStepTranslation(userText, words){
    var norm = normalize(userText || '');
    var missed = [], known = [];
    words.forEach(function(w){
      if(isNameMeaning(w.meaning)){ known.push(w); return; }
      var tokens = meaningTokens(w.meaning);
      var hit = tokens.length===0 ? true : tokens.some(function(tok){ return norm.indexOf(tok) !== -1; });
      (hit ? known : missed).push(w);
    });
    return {missed:missed, known:known};
  }
  function renderWordCheck(check){
    var panel = document.getElementById('sugyaWordCheck');
    if(!check || (!check.missed.length && !check.known.length)){ panel.hidden = true; panel.innerHTML=''; return; }
    panel.hidden = false;
    panel.innerHTML = '';
    if(check.missed.length){
      var title = document.createElement('p');
      title.className = 'lede';
      title.innerHTML = '<b>📝 מילים כדאי לשנן מהתרגום שלכם:</b>';
      panel.appendChild(title);
      var list = document.createElement('div');
      list.className = 'dict-list';
      check.missed.forEach(function(w){
        var row = document.createElement('div');
        row.className = 'dict-item word-missed';
        row.innerHTML = '<b>'+displayText(w.term)+'</b><span>'+w.meaning+'</span>';
        list.appendChild(row);
      });
      panel.appendChild(list);
    } else {
      var ok = document.createElement('p');
      ok.className = 'banner great';
      ok.textContent = '✓ התרגום שלכם כיסה יפה את מילות המפתח של הקטע הזה!';
      panel.appendChild(ok);
    }
  }
  function getMissedWordsLog(){
    try{ return JSON.parse(localStorage.getItem(pKey('gemaraMissedWordsLog'))||'{}'); }catch(e){ return {}; }
  }
  function saveMissedWordsForSugya(sugyaId, missedTerms){
    var log = getMissedWordsLog();
    log[sugyaId] = missedTerms.slice();
    try{ localStorage.setItem(pKey('gemaraMissedWordsLog'), JSON.stringify(log)); }catch(e){}
  }
  function startWordReviewCheckpoint(unitId, sugyaIds){
    var log = getMissedWordsLog();
    var missedTerms = [];
    sugyaIds.forEach(function(sid){ (log[sid]||[]).forEach(function(t){ if(missedTerms.indexOf(t)===-1) missedTerms.push(t); }); });
    var pool = DICTIONARY.filter(function(w){ return missedTerms.indexOf(w.term) !== -1; });
    if(pool.length < 8){
      var wholePool = wordsThroughSugyas(sugyaIds).filter(function(w){ return pool.indexOf(w) === -1; });
      pool = pool.concat(sampleWords(wholePool, 10 - pool.length));
    }
    var n = Math.min(pool.length, 16);
    openStation(sampleWords(pool, n), function(){
      dbSaveItem(unitId, {mastered:true, stars:3, bestScore:1});
      document.getElementById('summaryTitle').textContent = 'שיננתם את המילים שהתקשיתם בהן!';
      document.getElementById('summaryText').textContent = 'עברתם משחק התאמה ומבחן על מילים שזיהינו שקצת התקשיתם בהן בארבע הסוגיות האחרונות. ככה הן נחרטות טוב יותר בזיכרון.';
      show('summary');
    });
  }
  function renderWordRecap(){
    var pool = DICTIONARY.filter(function(w){ return sugyaMissedWords.indexOf(w.term) !== -1; });
    var list = document.getElementById('wordRecapList');
    list.innerHTML = '';
    pool.forEach(function(w){
      var row = document.createElement('div');
      row.className = 'dict-item word-missed';
      row.innerHTML = '<b>'+displayText(w.term)+'</b><span>'+w.meaning+'</span>';
      list.appendChild(row);
    });
    document.getElementById('wordRecapCount').textContent = pool.length;
  }
  function afterSugyaContent(){
    saveSugyaBookmark('recap');
    saveMissedWordsForSugya(currentSugya.id, sugyaMissedWords);
    if(sugyaMissedWords.length){
      renderWordRecap();
      show('wordrecap');
    } else {
      proceedToQuickCheckThenReflect();
    }
  }
  function proceedToQuickCheckThenReflect(){
    var sugyaForCheck = currentSugya;
    startQuickCheck(sugyaForCheck, function(){
      startSugyaTools(sugyaForCheck, function(){
        startSugyaInsight(sugyaForCheck, function(){
          var built = false;
          startSugyaBuild(sugyaForCheck, function(){
            startReflect(sugyaForCheck.id, function(){
              // the learner already rebuilt the whole map: skip the older ordering game
              if(built) finishSugya(); else startSugyaFlow(sugyaForCheck);
            });
          });
          built = currentView === 'sugya-build';
        });
      });
    });
  }
  document.getElementById('btnWordRecapContinue').addEventListener('click', function(){ proceedToQuickCheckThenReflect(); });

  // ---------- quick check (immediate retrieval practice right after finishing a sugya) ----------
  var qcQuestions = [], qcIdx = 0, qcCorrect = 0, qcAnswered = false, qcOnDone = null, qcShown = [];
  function startQuickCheck(sugyaData, onDone){
    qcOnDone = onDone;
    qcQuestions = shuffleArr(sugyaData.steps.slice()).slice(0, Math.min(2, sugyaData.steps.length));
    qcIdx = 0; qcCorrect = 0;
    renderQuickCheck();
    show('quickcheck');
  }
  function renderQuickCheck(){
    if(qcIdx >= qcQuestions.length){ finishQuickCheck(); return; }
    qcAnswered = false;
    var step = qcQuestions[qcIdx];
    document.getElementById('qcProgress').textContent = 'שאלה '+(qcIdx+1)+' מתוך '+qcQuestions.length;
    document.getElementById('qcText').textContent = displayText(step.text);
    document.getElementById('qcQuestion').textContent = step.question;
    document.getElementById('qcBanner').hidden = true;
    document.getElementById('btnQcNext').hidden = true;
    var box = document.getElementById('qcChoices');
    box.innerHTML = '';
    qcShown = getShownChoices(step);
    qcShown.forEach(function(ch, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = ch.text;
      b.addEventListener('click', function(){ answerQuickCheck(i, step, box); });
      box.appendChild(b);
    });
  }
  function answerQuickCheck(i, step, box){
    if(qcAnswered) return;
    qcAnswered = true;
    var correct = !!qcShown[i].isCorrect;
    if(correct) qcCorrect++;
    adjustAdaptiveLevel(correct);
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(qcShown[idx].isCorrect) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    var banner = document.getElementById('qcBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (correct ? 'great' : 'retry');
    banner.textContent = correct ? '✓ מצוין, זה נטמע!' : ('לא בדיוק — התשובה: "'+cleanChoiceText(step.choices[step.correct])+'"');
    document.getElementById('btnQcNext').hidden = false;
  }
  document.getElementById('btnQcNext').addEventListener('click', function(){ qcIdx++; renderQuickCheck(); });
  function finishQuickCheck(){
    var cb = qcOnDone; qcOnDone = null;
    if(cb) cb();
  }

  // ---------- reflect ("teach-back" in the learner's own words, saved to a personal notebook) ----------
  var NOTEBOOK_KEY = pKey('gemaraNotebookV1');
  function loadNotebook(){ try{ return JSON.parse(localStorage.getItem(NOTEBOOK_KEY)||'[]'); }catch(e){ return []; } }
  function saveNotebookEntry(sugyaId, title, text){
    var nb = loadNotebook();
    nb.push({sugyaId:sugyaId, title:title, text:text, date: todayStr()});
    if(nb.length > 200) nb = nb.slice(-200);
    try{ localStorage.setItem(NOTEBOOK_KEY, JSON.stringify(nb)); }catch(e){}
  }
  // ---- content error reports: a learner/parent/rabbi flags a step; kept per profile, shown in the parent dashboard ----
  var REPORTS_KEY = pKey('gemaraReportsV1');
  function loadReports(){ try{ var r = JSON.parse(localStorage.getItem(REPORTS_KEY)||'[]'); return Array.isArray(r) ? r : []; }catch(e){ return []; } }
  function saveReports(list){ try{ localStorage.setItem(REPORTS_KEY, JSON.stringify(list.slice(-100))); }catch(e){} }
  function addReport(sid, idx, kind, note, q){
    var list = loadReports();
    list.push({id:sid+'#'+idx, kind:String(kind||'').slice(0,40), note:String(note||'').trim().slice(0,500), q:String(q||'').slice(0,160), date:todayStr()});
    saveReports(list);
  }
  var reflectOnDone = null, reflectSugyaId = null, reflectSugyaData = null;
  var REFLECT_FRAMES = ['המשנה אומרת ש', 'הגמרא שואלת / מקשה / עונה ', 'בסוף מסיקים ש'];
  function reflectRetell(){ var r = reflectSugyaData && reflectSugyaData.insight && reflectSugyaData.insight.retell; return Array.isArray(r) && r.length === 3 ? r : null; }
  function startReflect(sugyaId, onDone){
    reflectSugyaId = sugyaId;
    reflectSugyaData = currentSugya;
    reflectOnDone = onDone;
    document.getElementById('reflectInput').value = '';
    ['reflectF1','reflectF2','reflectF3'].forEach(function(id){ document.getElementById(id).value = ''; });
    var framed = !!reflectRetell();
    document.getElementById('reflectFrames').hidden = !framed;
    document.getElementById('reflectInput').hidden = framed;
    document.getElementById('reflectModel').hidden = true;
    document.getElementById('reflectWriteWrap').hidden = false;
    document.getElementById('reflectCompareWrap').hidden = true;
    show('reflect');
  }
  function showReflectCompare(yourText){
    document.getElementById('reflectWriteWrap').hidden = true;
    document.getElementById('reflectCompareWrap').hidden = false;
    document.getElementById('reflectYourText').innerHTML = '<b>מה שכתבתם:</b> ' + yourText.replace(/</g,'&lt;').replace(/\n/g,'<br>');
    var model = reflectRetell(), mbox = document.getElementById('reflectModel'), ml = document.getElementById('reflectModelList');
    mbox.hidden = !model; ml.innerHTML = '';
    if(model) model.forEach(function(t, i){
      var row = document.createElement('label'); row.className = 'dict-item';
      var cb = document.createElement('input'); cb.type = 'checkbox';
      var sp = document.createElement('span'); sp.textContent = ' ' + (i + 1) + '. ' + t.trim() + ' ';
      var chk = document.createElement('small'); chk.textContent = '(כיסיתי את זה? סמנו)';
      row.append(cb, sp, chk); ml.appendChild(row);
    });
    var list = document.getElementById('reflectCompareList');
    list.innerHTML = '';
    (reflectSugyaData ? reflectSugyaData.steps : []).forEach(function(step, i){
      if(!step.explain) return;
      var row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = '<b>שלב '+(i+1)+'</b><span>'+step.explain+'</span>';
      list.appendChild(row);
    });
  }
  function finishReflect(){
    var cb = reflectOnDone; reflectOnDone = null;
    if(cb) cb();
  }
  document.getElementById('btnReflectSave').addEventListener('click', function(){
    var text;
    if(reflectRetell()){
      text = ['reflectF1','reflectF2','reflectF3'].map(function(id, i){
        var v = document.getElementById(id).value.trim();
        return v ? REFLECT_FRAMES[i] + v : '';
      }).filter(Boolean).join('\n');
    } else text = document.getElementById('reflectInput').value.trim();
    if(!text){ finishReflect(); return; }
    var unit = activeUnits().find(function(u){ return u.id === reflectSugyaId; });
    saveNotebookEntry(reflectSugyaId, unit ? unit.title : reflectSugyaId, text);
    showReflectCompare(text);
  });
  document.getElementById('btnReflectSkip').addEventListener('click', function(){ finishReflect(); });
  document.getElementById('btnReflectCompareContinue').addEventListener('click', function(){ finishReflect(); });

  function renderNotebook(){
    var nb = loadNotebook().slice().reverse();
    var list = document.getElementById('notebookList');
    list.innerHTML = '';
    document.getElementById('notebookEmpty').hidden = nb.length > 0;
    nb.forEach(function(entry){
      var row = document.createElement('div');
      row.className = 'dict-item';
      var title = document.createElement('b'); title.textContent = entry.title+' · '+entry.date;
      var text = document.createElement('span'); text.textContent = entry.text;
      row.append(title, text);
      list.appendChild(row);
    });
  }
  document.getElementById('btnOpenNotebook').addEventListener('click', function(){ renderNotebook(); show('notebook'); });
  document.getElementById('btnNotebookBack').addEventListener('click', function(){ show('home'); });

  // ---------- hard words (personalized weak-word review, built from the learner's own real mistakes) ----------
  function allMissedWords(){
    var log = getMissedWordsLog();
    var terms = [];
    Object.keys(log).forEach(function(sid){ (log[sid]||[]).forEach(function(t){ if(terms.indexOf(t)===-1) terms.push(t); }); });
    return DICTIONARY.filter(function(w){ return terms.indexOf(w.term) !== -1; });
  }
  function renderHardWords(){
    var pool = allMissedWords();
    var list = document.getElementById('hardWordsList');
    list.innerHTML = '';
    document.getElementById('hardWordsEmpty').hidden = pool.length > 0;
    document.getElementById('btnHardWordsPractice').hidden = pool.length === 0;
    pool.forEach(function(w){
      var row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = '<b>'+displayText(w.term)+'</b><span>'+w.meaning+'</span>';
      list.appendChild(row);
    });
  }
  document.getElementById('btnOpenHardWords').addEventListener('click', function(){
    withContent(this,function(){ return loadReviewContent(true); },function(){ renderHardWords(); show('hardwords'); });
  });
  document.getElementById('btnHardWordsBack').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnHardWordsPractice').addEventListener('click', function(){
    var pool = allMissedWords();
    if(pool.length < 4) return;
    startVocab({id:'hardWordsQuiz', mode:'random', words: sampleWordsInterleaved(pool, Math.min(10, pool.length))});
    show('vocab');
  });
  function setAuditNote(el, sugya){
    if(!el) return;
    var ok = !!(sugya && sugya.audited === true);
    el.className = ok ? 'audited-note' : 'audited-note unaudited';
    el.textContent = ok ? ('✓ ההסברים בסוגיה זו נבדקו מול ספריא ורש״י' + (sugya.rabbiApproved === true ? ' ✓ ועברו בדיקת רב' : '')) : 'ההסברים בסוגיה זו עדיין לא נבדקו מול המקורות';
  }
  function startSugya(sugyaData,saved){
    if(saved && typeof saved.fps === 'string' && saved.fps !== stepsFps(sugyaData)) saved = null; // the sugya's steps changed since the bookmark was saved
    currentSugya = sugyaData;
    sugyaIdx = 0; sugyaCorrectCount = 0;
    sugyaMissedWords = [];
    sugyaStepState = sugyaData.steps.map(function(){ return null; });
    sugyaShownByIdx = [];
    if(Number.isInteger(saved?.step) && saved.step >= 0 && saved.step < sugyaData.steps.length){
      sugyaIdx = saved.step;
      if(Array.isArray(saved.answers)){
        sugyaStepState = sugyaData.steps.map(function(question,i){
          var entry = saved.answers[i];
          if(!Number.isInteger(entry?.choice) || entry.choice < -1 || entry.choice >= question.choices.length) return null;
          var choicesUsed = (Array.isArray(entry.shown) && entry.shown.length) ? entry.shown :
            getDisplayChoices(question).map(function(t,j){ return {text:cleanChoiceText(t), isCorrect:j === question.correct}; });
          var skipped = entry.choice === -1, correct = !skipped && !!(choicesUsed[entry.choice] && choicesUsed[entry.choice].isCorrect);
          var translation = typeof entry.translation === 'string' ? entry.translation : '';
          var wordCheck = checkStepTranslation(translation,wordsInStepText(question));
          wordCheck.missed.forEach(function(w){ if(!sugyaMissedWords.includes(w.term)) sugyaMissedWords.push(w.term); });
          if(correct) sugyaCorrectCount++;
          return {chosenIndex:entry.choice,correct:correct,skipped:skipped,bannerText:correct ? pick(GREAT) : null,
            choicesUsed:choicesUsed,wordCheck:wordCheck,translation:translation};
        });
      }
    }
    var topicUnit = (activeUnits().filter(function(u){ return u.id === sugyaData.id; })[0]) || null;
    document.getElementById('sugyaEyebrow').textContent = (topicUnit && (topicUnit.group || topicUnit.title)) || 'סוגיה';
    // genuine connective sentence to the sugya just finished — only when one
    // was actually found and written for this sugya (see sugyaData.bridge);
    // shown for the whole sugya, not just its first step, as a standing
    // reminder of how it fits into the broader discussion
    var bridge = document.getElementById('sugyaBridge');
    if(sugyaData.prevLink || sugyaData.bridge){ bridge.hidden = false; bridge.textContent = '🔗 ' + (sugyaData.prevLink || sugyaData.bridge); }
    else bridge.hidden = true;
    tbOnStartSugya();
    tbWhereOpen = sugyaIdx === 0;
    renderSugyaStep();
    if(typeof saved?.draft === 'string' && !sugyaAnswered){
      document.getElementById('sugyaTranslateInput').value = saved.draft;
    }
    if(!saved) saveSugyaBookmark('sugya');
  }
  function saveSugyaBookmark(stage){
    saveStudyBookmark(currentSugya.id,{
      stage:stage,fps:stepsFps(currentSugya),step:Math.min(sugyaIdx,currentSugya.steps.length-1),draft:document.getElementById('sugyaTranslateInput').value,
      answers:sugyaStepState.map(function(answer){ return answer && {choice:answer.chosenIndex,translation:answer.translation,shown:answer.choicesUsed}; })
    });
  }
  document.getElementById('sugyaTranslateInput').addEventListener('input',function(){ saveSugyaBookmark('sugya'); });
  function renderSugyaStep(){
    stopSpeaking();
    var step = currentSugya.steps[sugyaIdx];
    var state = sugyaStepState[sugyaIdx];
    sugyaAnswered = !!state;
    var dots = document.getElementById('sugyaDots');
    dots.innerHTML = '';
    currentSugya.steps.forEach(function(_,i){
      var s = document.createElement('span');
      if(i < sugyaIdx) s.className='done'; else if(i===sugyaIdx) s.className='active';
      dots.appendChild(s);
    });
    document.getElementById('sugyaTitle').textContent = step.bonus ? 'בונוס — להעמיק עוד' : 'הגמרא שואלת';
    document.getElementById('sugyaText').textContent = displayText(step.text);
    document.getElementById('sugyaSource').textContent = currentSugya['source'+step.source] || currentSugya.source33b;
    setAuditNote(document.getElementById('sugyaAuditNote'), currentSugya);
    document.getElementById('sugyaQuestion').textContent = step.question;
    closeSugyaReport();
    document.getElementById('btnSugyaPrev').hidden = sugyaIdx === 0;
    var choicesList;
    if(state){ choicesList = state.choicesUsed; }
    else {
      // shown order is decided once per step and reused on re-render (unless the number of choices changed, e.g. adaptive level crossed 50)
      var cached = sugyaShownByIdx[sugyaIdx];
      if(!cached || cached.length !== getDisplayChoices(step).length){ cached = getShownChoices(step); sugyaShownByIdx[sugyaIdx] = cached; }
      choicesList = cached;
    }
    var box = document.getElementById('sugyaChoices');
    box.innerHTML = '';
    choicesList.forEach(function(ch, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = ch.text;
      b.addEventListener('click', function(){ answerSugya(i, box, choicesList); });
      box.appendChild(b);
    });
    if(state){
      document.getElementById('sugyaTranslateBox').hidden = true;
      document.getElementById('sugyaQABlock').hidden = false;
      reviewSugyaState(step, state, box);
    } else {
      document.getElementById('sugyaBanner').hidden = true;
      document.getElementById('sugyaExplain').hidden = true;
      document.getElementById('sugyaWordCheck').hidden = true;
      document.getElementById('sugyaWordCheck').innerHTML = '';
      document.getElementById('btnSugyaHint').hidden = false;
      document.getElementById('btnSugyaSkipStep').hidden = false;
      document.getElementById('btnSugyaNext').hidden = true;
      document.getElementById('sugyaTranslateInput').value = '';
      document.getElementById('sugyaTranslateWarn').hidden = true;
      document.getElementById('sugyaTranslateBox').hidden = false;
      document.getElementById('sugyaQABlock').hidden = true;
    }
    tbOnRenderStep();
    tbRenderWhere();
    if(state) document.getElementById('sugyaWordHelp').hidden = true; else mountWordHelp(document.getElementById('sugyaWordHelp'), step.text);
  }
  document.getElementById('btnSugyaTranslateContinue').addEventListener('click', function(){
    var typed = document.getElementById('sugyaTranslateInput').value.trim();
    if(!typed){
      document.getElementById('sugyaTranslateWarn').hidden = false;
      return;
    }
    sugyaCurrentTranslation = typed;
    document.getElementById('sugyaTranslateBox').hidden = true;
    document.getElementById('sugyaQABlock').hidden = false;
  });
  function reviewSugyaState(step, state, box){
    tbShowContentQ(true);
    document.getElementById('sugyaWordHelp').hidden = true;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(state.choicesUsed[idx] && state.choicesUsed[idx].isCorrect) btn.classList.add('correct');
      else if(idx === state.chosenIndex) btn.classList.add('wrong');
    });
    var banner = document.getElementById('sugyaBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (state.correct ? 'great' : (state.skipped ? 'good' : 'retry'));
    banner.textContent = state.correct ? state.bannerText : (state.skipped ? ('דילגתם על השאלה הזו — התשובה הייתה: "' + cleanChoiceText(step.choices[step.correct]) + '"') : ('כמעט — התשובה הנכונה: "' + cleanChoiceText(step.choices[step.correct]) + '"'));
    var explainEl = document.getElementById('sugyaExplain');
    explainEl.hidden = false;
    explainEl.innerHTML = '<b>למה? </b>' + step.explain;
    renderWordCheck(state.wordCheck);
    document.getElementById('btnSugyaHint').hidden = true;
    document.getElementById('btnSugyaSkipStep').hidden = true;
    document.getElementById('btnSugyaNext').hidden = false;
  }
  function answerSugya(i, box, choicesList){
    if(sugyaAnswered) return;
    sugyaAnswered = true;
    var step = currentSugya.steps[sugyaIdx];
    var correct = !!(choicesList[i] && choicesList[i].isCorrect);
    var bannerText = correct ? pick(GREAT) : null;
    var wordCheck = checkStepTranslation(sugyaCurrentTranslation, wordsInStepText(step));
    wordCheck.missed.forEach(function(w){
      if(sugyaMissedWords.indexOf(w.term) === -1) sugyaMissedWords.push(w.term);
    });
    sugyaStepState[sugyaIdx] = {chosenIndex:i, correct:correct, bannerText:bannerText, choicesUsed:choicesList, wordCheck:wordCheck, translation:sugyaCurrentTranslation};
    saveSugyaBookmark('sugya');
    if(!correct) tbMissAdd(currentSugya.id, sugyaIdx, step.question);
    if(correct) sugyaCorrectCount++;
    adjustAdaptiveLevel(correct);
    reviewSugyaState(step, sugyaStepState[sugyaIdx], box);
  }
  function closeSugyaReport(){
    document.getElementById('sugyaReportBox').hidden = true;
    document.getElementById('btnSugyaReport').setAttribute('aria-expanded', 'false');
    document.getElementById('sugyaReportMsg').textContent = '';
  }
  document.getElementById('btnSugyaReport').addEventListener('click', function(){
    var box = document.getElementById('sugyaReportBox'), open = !box.hidden;
    if(open){ closeSugyaReport(); return; }
    box.hidden = false; this.setAttribute('aria-expanded', 'true');
    document.getElementById('sugyaReportNote').value = '';
    try{ document.getElementById('sugyaReportNote').focus(); }catch(e){}
  });
  document.getElementById('btnSugyaReportCancel').addEventListener('click', closeSugyaReport);
  document.getElementById('btnSugyaReportSave').addEventListener('click', function(){
    if(!currentSugya) return;
    var note = document.getElementById('sugyaReportNote').value.trim();
    var step = currentSugya.steps[sugyaIdx] || {};
    addReport(currentSugya.id, sugyaIdx, document.getElementById('sugyaReportKind').value, note, step.question);
    var msg = document.getElementById('sugyaReportMsg');
    msg.textContent = 'תודה! הדיווח נשמר, ותוכלו לראות ולהעתיק אותו בלוח ההורה.';
    setTimeout(function(){ if(currentView === 'sugya') closeSugyaReport(); }, 1200);
  });
  document.getElementById('btnSugyaHint').addEventListener('click', function(){
    var banner = document.getElementById('sugyaBanner');
    banner.hidden = false;
    banner.className = 'banner good';
    banner.textContent = '💡 רמז: קראו שוב את הטקסט למעלה לאט, מילה-מילה, ונסו לתרגם אותו לעצמכם קודם. מה החכם שם בכלל מנסה לומר?';
  });
  document.getElementById('btnSugyaSkipStep').addEventListener('click', function(){
    if(sugyaAnswered) return;
    requestSugyaSkip(
      'כדאי לנסות לענות על השאלה בעצמכם קודם — אתם קרובים יותר ממה שאתם חושבים! אם בכל זאת תדלגו, השאלה תיספר כלא נכונה ויירדו '+STEP_SKIP_PENALTY+' מטבעות.',
      function(){
        sugyaAnswered = true;
        var step = currentSugya.steps[sugyaIdx];
        var box = document.getElementById('sugyaChoices');
        var choicesList = sugyaShownByIdx[sugyaIdx] || getShownChoices(step);
        var wordCheck = checkStepTranslation(sugyaCurrentTranslation, wordsInStepText(step));
        sugyaStepState[sugyaIdx] = {chosenIndex:-1, correct:false, bannerText:null, choicesUsed:choicesList, wordCheck:wordCheck, skipped:true, translation:sugyaCurrentTranslation};
        saveSugyaBookmark('sugya');
        tbMissAdd(currentSugya.id, sugyaIdx, step.question);
        deductCoins(STEP_SKIP_PENALTY);
        document.getElementById('sugyaTranslateBox').hidden = true;
        document.getElementById('sugyaQABlock').hidden = false;
        reviewSugyaState(step, sugyaStepState[sugyaIdx], box);
      }
    );
  });
  document.getElementById('btnSugyaPrev').addEventListener('click', function(){
    if(sugyaIdx > 0){ sugyaIdx--; renderSugyaStep(); saveSugyaBookmark('sugya'); }
  });
  function goNextSugyaStep(){
    sugyaIdx++;
    tbWhereOpen = false;
    if(sugyaIdx >= currentSugya.steps.length){
      saveSugyaBookmark('rashi');
      startRashiCorner(currentSugya, function(){ afterSugyaContent(); });
      return;
    }
    renderSugyaStep();
    saveSugyaBookmark('sugya');
  }
  document.getElementById('btnSugyaNext').addEventListener('click', goNextSugyaStep);
  document.getElementById('btnSugyaExit').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnSugyaSkipAll').addEventListener('click', function(){
    requestSugyaSkip(
      'הסוגיה הזאת שווה להשקיע בה — נסו להמשיך צעד-צעד, גם אם זה לוקח זמן. אם בכל זאת תדלגו, תפספסו את כל התוכן ויירדו '+SUGYA_SKIP_PENALTY+' מטבעות (בלי שום פיצוי על ה"סיום").',
      function(){
        dbSaveItem(currentSugya.id, {mastered:true, stars:1, bestScore:0, skipped:true}, {noAward:true});
        deductCoins(SUGYA_SKIP_PENALTY);
        show('map');
      }
    );
  });
  // ---------- learner's toolbox: the recurring moves of a sugya, and an optional role tag per step ----------
  var TB_ORDER = ['makor','sheela','kushya','terutz','raaya','dchiya','siyum'];
  var TB_ROLES = {
    makor:{name:'מקור', icon:'📜', color:'#8a6d3b', explain:'המקום שממנו יוצאים לדרך: משנה, ברייתא, סיפור מעשה, או מה שאמר חכם.', signals:['מתני׳','תנו רבנן','תניא','איתמר','אמר רב… / אמר רבי…','ההוא גברא (סיפור)']},
    sheela:{name:'שאלה', icon:'❓', color:'#3d6fa8', explain:'הגמרא שואלת משהו שעוד לא ברור — למה? מאיפה? מה ההבדל?', signals:['מאי טעמא','מנא הני מילי','איבעיא להו','היכי דמי','מאי בינייהו','מאי קא משמע לן','וממאי']},
    kushya:{name:'קושיה', icon:'⚔️', color:'#b5543a', explain:'מביאים משהו שסותר את מה שנאמר — ״אבל זה לא מסתדר!״', signals:['מיתיבי','איתיביה','מתיב','מתקיף לה','ורמינהי','והא תניא','והאמר','ואם איתא','אי הכי']},
    terutz:{name:'תירוץ', icon:'🔑', color:'#4f8a5b', explain:'מיישבים את הקושיה או עונים על השאלה — ״זה כן מסתדר, כי…״', signals:['הכא במאי עסקינן','לא קשיא','כאן… כאן…','אמר לך','צריכא','לא צריכא','אוקימנא']},
    raaya:{name:'ראיה', icon:'🔍', color:'#7a5aa6', explain:'מביאים הוכחה שמחזקת את הדברים.', signals:['תא שמע','שמע מינה','תניא כוותיה','דיקא נמי','איתמר נמי','הכי נמי מסתברא']},
    dchiya:{name:'דחייה', icon:'✋', color:'#a0702a', explain:'מראים שהוכחה או השוואה לא באמת עובדות — ״זה שונה!״', signals:['דילמא','מי דמי','שאני התם','ולא היא','ליכא למשמע מינה']},
    siyum:{name:'סיום', icon:'🏁', color:'#2c2111', explain:'איך הדיון נגמר: הדעה נדחתה (תיובתא), השאלה נשארה פתוחה (תיקו), או שנפסקה הלכה.', signals:['תיובתא','תיקו','הלכתא / והלכתא']}
  };
  var TB_EXAMPLES = {
    makor:{id:'sugya6', step:0, cue:'אמר רב הונא'},
    sheela:{id:'sugya6', step:1, cue:'מאי טעמא'},
    kushya:{id:'sugya1', step:3, cue:'מתקיף לה', upTo:'שלא בא לעולם'},
    terutz:{id:'sugya4', step:2, cue:'אמר לך', upTo:'מי אלימא ממתניתין'},
    raaya:{id:'sugya4', step:0, cue:'תניא כוותיה', upTo:'ונגנבה'},
    dchiya:{id:'sugya4', step:3, cue:'מי דמי'},
    siyum:{id:'sugya10', step:1, cue:'והלכתא'}
  };
  var TB_QUIZ = [
    {kind:'word', word:'מיתיבי', role:'kushya'},
    {kind:'word', word:'תא שמע', role:'raaya'},
    {kind:'word', word:'תיקו', role:'siyum'},
    {kind:'word', word:'מאי טעמא', role:'sheela'},
    {kind:'word', word:'הכא במאי עסקינן', role:'terutz'},
    {kind:'snip', id:'sugya10', step:0, role:'makor'},
    {kind:'snip', id:'sugya9', step:3, role:'dchiya'},
    {kind:'snip', id:'sugya21', step:0, upTo:'וחייב', role:'kushya'}
  ];

  function tbSeenKey(){ return pKey('gemaraToolboxSeen'); }
  function tbIsNikud(c){ return /[֑-ׇ]/.test(c); }
  // nikud-insensitive search of cue inside the displayed text; returns [start,end) in that text
  function tbFindSpan(disp, cue){
    if(!cue) return null;
    var plain = '', map = [];
    for(var i=0;i<disp.length;i++){ var c = disp.charAt(i); if(tbIsNikud(c)) continue; plain += c; map.push(i); }
    var needle = stripNikud(cue);
    var k = plain.indexOf(needle);
    if(k < 0 || !needle.length) return null;
    var e = map[k + needle.length - 1] + 1;
    while(e < disp.length && tbIsNikud(disp.charAt(e))) e++;
    return [map[k], e];
  }
  function tbFillMarked(el, disp, cue){
    var sp = tbFindSpan(disp, cue);
    el.textContent = '';
    if(!sp){ el.textContent = disp; return; }
    el.appendChild(document.createTextNode(disp.slice(0, sp[0])));
    var m = document.createElement('mark'); m.className = 'tb-mark'; m.textContent = disp.slice(sp[0], sp[1]);
    el.appendChild(m);
    el.appendChild(document.createTextNode(disp.slice(sp[1])));
  }
  function tbSnippet(text, upTo){
    var disp = displayText(text);
    if(!upTo) return disp;
    var sp = tbFindSpan(disp, upTo);
    return sp ? disp.slice(0, sp[1]) : disp;
  }
  function tbSugyaTitle(id){
    var t = null;
    CHAPTERS.forEach(function(ch){ (ch.units||[]).forEach(function(u){ if(!t && u.id === id) t = u.title; }); });
    return t || id;
  }
  function tbOptions(correct, exclude){
    // always offer every move (except a second valid role of the same step), so the learner learns to tell all seven apart
    var others = TB_ORDER.filter(function(r){ return r !== correct && r !== exclude; });
    return shuffleArr([correct].concat(others));
  }
  function tbRoleLabel(r){ return TB_ROLES[r].icon + ' ' + TB_ROLES[r].name; }

  // ---- role question inside the sugya flow (never affects stars, coins or mastery) ----
  var tbRoleState = [];
  function tbShowContentQ(on){
    document.getElementById('sugyaQuestion').hidden = !on;
    document.getElementById('sugyaChoices').hidden = !on;
  }
  function tbOnStartSugya(){
    tbRoleState = []; tbRoleTry = [];
    var seen = false;
    try{ seen = !!localStorage.getItem(tbSeenKey()); }catch(e){}
    document.getElementById('sugyaToolboxOffer').hidden = seen;
  }
  // fixed tag on every step once the learner has named the move: icon + name (+ Hebrew ordinal when the same move repeats
  // under one question, e.g. "תירוץ ב׳"), so the shape of the argument stays visible at a glance
  var TB_ORD = ['א׳','ב׳','ג׳','ד׳','ה׳','ו׳','ז׳','ח׳','ט׳','י׳'];
  function tbStepOrdinal(sugya, idx){
    // numbered only inside a run of consecutive steps with the same move (e.g. two answers in a row to one question)
    var steps = sugya.steps, role = steps[idx].role;
    if(!role || role === 'makor' || role === 'sheela' || role === 'siyum') return '';
    var lo = idx, hi = idx;
    while(lo > 0 && steps[lo-1].role === role) lo--;
    while(hi < steps.length-1 && steps[hi+1].role === role) hi++;
    var pos = idx - lo + 1, total = hi - lo + 1;
    return total >= 2 && pos <= TB_ORD.length ? TB_ORD[pos-1] : '';
  }
  function tbRenderStepTag(step, rs){
    var el = document.getElementById('sugyaStepTag');
    if(!el) return;
    if(!rs || !step || !step.role || !TB_ROLES[step.role]){ el.hidden = true; return; }
    var R = TB_ROLES[step.role], ord = tbStepOrdinal(currentSugya, sugyaIdx);
    el.hidden = false;
    el.style.setProperty('--tb-c', R.color);
    el.textContent = R.icon + ' ' + R.name + (ord ? ' ' + ord : '');
  }
  function tbOnRenderStep(){
    var step = currentSugya.steps[sugyaIdx];
    var block = document.getElementById('sugyaRoleBlock');
    tbShowContentQ(true);
    if(!step || !step.role){ block.hidden = true; return; }
    var rs = tbRoleState[sugyaIdx];
    tbRenderStepTag(step, rs);
    if(rs){
      tbRenderRoleReview(step, rs);
      block.hidden = false;
      tbFillMarked(document.getElementById('sugyaText'), displayText(step.text), step.roleCue);
    } else {
      block.hidden = true;
    }
  }
  // quick toolbox popup inside the sugya (does not leave the screen): the seven moves with their signal words
  function openToolboxOverlay(opts){
    opts = opts || {};
    var overlay = document.createElement('div'); overlay.className = 'admin-skip-overlay tb-overlay';
    var box = document.createElement('div'); box.className = 'admin-skip-box tb-overlay-box';
    var h = document.createElement('h3'); h.textContent = opts.title || '🧰 ארגז הכלים';
    box.appendChild(h);
    if(opts.text){ var p = document.createElement('p'); p.textContent = opts.text; box.appendChild(p); }
    TB_ORDER.forEach(function(key){
      var R = TB_ROLES[key];
      var card = document.createElement('div'); card.className = 'tb-move';
      card.style.setProperty('--tb-c', R.color);
      var hh = document.createElement('h4'); hh.textContent = R.icon + ' ' + R.name;
      var pp = document.createElement('p'); pp.textContent = R.explain;
      var chips = document.createElement('div'); chips.className = 'tb-chips';
      R.signals.forEach(function(sig){ var c = document.createElement('span'); c.className = 'tb-chip'; c.textContent = sig; chips.appendChild(c); });
      card.appendChild(hh); card.appendChild(pp); card.appendChild(chips);
      box.appendChild(card);
    });
    var row = document.createElement('div'); row.className = 'btn-row';
    var ok = document.createElement('button'); ok.type = 'button'; ok.className = 'btn btn-primary'; ok.textContent = opts.button || 'סגירה';
    row.appendChild(ok); box.appendChild(row);
    overlay.appendChild(box); document.body.appendChild(overlay);
    function close(){ if(overlay.parentNode) overlay.parentNode.removeChild(overlay); if(opts.onClose) opts.onClose(); }
    ok.addEventListener('click', close);
    overlay.addEventListener('click', function(e){ if(e.target === overlay) close(); });
    ok.focus();
  }
  var tbRoleTry = [];
  function tbStartRoleQuestion(step){
    var opts = tbOptions(step.role, step.role2);
    var box = document.getElementById('sugyaRoleChoices');
    box.innerHTML = '';
    opts.forEach(function(r, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = tbRoleLabel(r);
      b.addEventListener('click', function(){ tbAnswerRole(step, opts, i); });
      box.appendChild(b);
    });
    (tbRoleTry[sugyaIdx] || []).forEach(function(r){
      var idx = opts.indexOf(r);
      if(idx >= 0){ box.children[idx].disabled = true; box.children[idx].classList.add('wrong'); }
    });
    document.getElementById('sugyaRoleBanner').hidden = true;
    document.getElementById('sugyaRoleBlock').hidden = false;
    tbShowContentQ(false);
  }
  function tbRoleFeedback(step, rs){
    var t = (rs.correct ? '✅ נכון! זה שלב של ' : 'כמעט — זה שלב של ') + tbRoleLabel(step.role) + '.';
    if(step.role2) t += ' (יש בו גם ' + tbRoleLabel(step.role2) + '.)';
    if(step.roleCue) t += ' מילות הסימן: ״' + step.roleCue + '״ — הן מסומנות בטקסט למעלה.';
    if(step.roleWhy) t += ' ' + step.roleWhy;
    return t;
  }
  function tbRenderRoleReview(step, rs){
    var box = document.getElementById('sugyaRoleChoices');
    box.innerHTML = '';
    rs.opts.forEach(function(r){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = tbRoleLabel(r); b.disabled = true;
      if(r === step.role) b.classList.add('correct');
      else if(r === rs.chosen) b.classList.add('wrong');
      box.appendChild(b);
    });
    var banner = document.getElementById('sugyaRoleBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (rs.correct ? 'great' : 'good');
    banner.textContent = tbRoleFeedback(step, rs);
  }
  function tbAnswerRole(step, opts, i){
    if(tbRoleState[sugyaIdx]) return;
    var chosen = opts[i];
    var tried = tbRoleTry[sugyaIdx];
    if(chosen !== step.role && !tried){
      // first miss: pop up the toolbox so the learner works it out alone, then try again
      tbRoleTry[sugyaIdx] = [chosen];
      var btn = document.getElementById('sugyaRoleChoices').children[i];
      if(btn){ btn.disabled = true; btn.classList.add('wrong'); }
      openToolboxOverlay({title:'🧰 לא בדיוק — עיינו בארגז הכלים', text:'כל מהלך בגמרא מזוהה לפי מילות סימן. קראו שוב את הקטע, חפשו את מילות הסימן, ונסו לבחור שוב.', button:'אני מוכן, ננסה שוב'});
      return;
    }
    tbRoleState[sugyaIdx] = {opts:opts, chosen:chosen, correct: chosen === step.role, retried: !!tried};
    tbRsrsRegister(currentSugya.id, sugyaIdx, chosen === step.role && !tried);
    tbRenderRoleReview(step, tbRoleState[sugyaIdx]);
    tbRenderStepTag(step, tbRoleState[sugyaIdx]);
    tbFillMarked(document.getElementById('sugyaText'), displayText(step.text), step.roleCue);
    tbShowContentQ(true);
  }
  document.getElementById('btnRoleToolbox').addEventListener('click', function(){
    openToolboxOverlay({title:'🧰 ארגז הכלים', text:'שבעה מהלכים שחוזרים בכל סוגיה, ומילות הסימן שלהם. חפשו אותן בטקסט.'});
  });
  document.getElementById('btnSugyaTranslateContinue').addEventListener('click', function(){
    if(document.getElementById('sugyaQABlock').hidden) return;
    var step = currentSugya && currentSugya.steps[sugyaIdx];
    if(!step || !step.role || tbRoleState[sugyaIdx] || sugyaStepState[sugyaIdx]) return;
    tbStartRoleQuestion(step);
  });

  // ---- sugya flow map ----
  function tbSugyaHasRoles(s){ return !!(s && s.steps && s.steps.some(function(st){ return st.role; })); }
  function tbFirstWords(text, n){
    var w = displayText(text).replace(/\s+/g,' ').trim().split(' ');
    return w.length > n ? w.slice(0, n).join(' ') + ' …' : w.join(' ');
  }
  function tbSugyaDaf(s){
    try{
      var stp = s.steps || [];
      if(!stp.length) return '';
      var a = s['source' + stp[0].source] || '';
      var b = s['source' + stp[stp.length-1].source] || '';
      if(!a) return '';
      if(!b || a === b) return a;
      var pre = 'בבא מציעא, ';
      var A = a.indexOf(pre) === 0 ? a.slice(pre.length) : a;
      var B = (b.indexOf(pre) === 0 ? b.slice(pre.length) : b).replace(/^דף\s*/, '');
      if(A.indexOf(B) >= 0) return a;
      return pre + A + ' – ' + B;
    }catch(e){ return ''; }
  }
  // mishna being explained + link to the previous sugya (data: sugya.mishnaCtx {halacha, quote, note}, sugya.prevLink)
  function tbContextBlock(s, withLink){
    var wrap = document.createElement('div');
    var mc = s && s.mishnaCtx;
    if(mc && mc.quote){
      var card = document.createElement('div'); card.className = 'tb-ctx';
      var h = document.createElement('b'); h.textContent = '📜 המשנה שהסוגיה מבארת' + (mc.halacha ? ' (משנה ' + mc.halacha + ')' : '');
      card.appendChild(h);
      var q = document.createElement('div'); q.className = 'tb-ctx-quote'; q.textContent = displayText('״' + mc.quote + '״');
      card.appendChild(q);
      if(mc.note){ var n = document.createElement('p'); n.textContent = mc.note; card.appendChild(n); }
      wrap.appendChild(card);
    }
    var link = s && (s.prevLink || (withLink ? s.bridge : ''));
    if(link){
      var lk = document.createElement('div'); lk.className = 'tb-ctx tb-ctx-link';
      var lh = document.createElement('b'); lh.textContent = '🔗 הקשר לסוגיה הקודמת';
      lk.appendChild(lh);
      var lp = document.createElement('p'); lp.textContent = link; lk.appendChild(lp);
      wrap.appendChild(lk);
    }
    return wrap;
  }
  function tbRenderFlowMap(container, s){
    container.innerHTML = '';
    var wrap = document.createElement('div'); wrap.className = 'tb-map';
    var h = document.createElement('h3'); h.className = 'tb-map-title';
    h.textContent = '🗺️ מפת הסוגיה — ' + tbSugyaTitle(s.id);
    wrap.appendChild(h);
    var daf = tbSugyaDaf(s);
    if(daf){ var dl = document.createElement('div'); dl.className = 'tb-map-daf'; dl.textContent = daf; wrap.appendChild(dl); }
    var aud = document.createElement('div');
    setAuditNote(aud, s);
    wrap.appendChild(aud);
    wrap.appendChild(tbContextBlock(s, true));
    var how = document.createElement('p'); how.className = 'tb-howto';
    how.textContent = 'כל עיגול הוא שלב אחד בדיון, לפי הסדר מלמעלה למטה. האייקון והצבע מראים מה הגמרא עושה בשלב הזה, והשורה שמתחת מסבירה במילים פשוטות מה נאמר.';
    wrap.appendChild(how);
    var nodes = [], used = {}, prevKey = null;
    s.steps.forEach(function(st){
      if(!st.role){ prevKey = null; return; }
      var key = st.text + '|' + st.role + '|' + (st.role2 || '') + '|' + (st.roleLabel || '');
      if(key === prevKey) return;
      prevKey = key;
      nodes.push(st);
      used[st.role] = 1; if(st.role2) used[st.role2] = 1;
    });
    var legend = document.createElement('div'); legend.className = 'tb-legend';
    TB_ORDER.forEach(function(r){
      if(!used[r]) return;
      var chip = document.createElement('span'); chip.className = 'tb-lg';
      chip.style.setProperty('--tb-c', TB_ROLES[r].color);
      chip.textContent = TB_ROLES[r].icon + ' ' + TB_ROLES[r].name;
      legend.appendChild(chip);
    });
    wrap.appendChild(legend);
    var flow = document.createElement('div'); flow.className = 'tb-flow';
    nodes.forEach(function(st){
      var R = TB_ROLES[st.role];
      var node = document.createElement('div'); node.className = 'tb-node';
      node.style.setProperty('--tb-c', R.color);
      var dot = document.createElement('div'); dot.className = 'tb-dot'; dot.textContent = R.icon;
      var body = document.createElement('div'); body.className = 'tb-node-body';
      var b = document.createElement('b'); b.textContent = R.name + (st.role2 ? (' + ' + TB_ROLES[st.role2].name) : '');
      body.appendChild(b);
      var aram = tbFirstWords(st.text, 7);
      if(st.roleLabel){
        var lab = document.createElement('span'); lab.className = 'tb-label'; lab.textContent = st.roleLabel;
        var ar = document.createElement('span'); ar.className = 'tb-aram'; ar.textContent = 'בגמרא: ' + aram;
        body.appendChild(lab); body.appendChild(ar);
      } else {
        var sp = document.createElement('span'); sp.textContent = aram;
        body.appendChild(sp);
      }
      node.appendChild(dot); node.appendChild(body);
      flow.appendChild(node);
    });
    wrap.appendChild(flow);
    if(s.mapConclusion){
      var cc = document.createElement('div'); cc.className = 'tb-conclusion';
      var cb = document.createElement('b'); cb.textContent = 'בסיכום: ';
      cc.appendChild(cb); cc.appendChild(document.createTextNode(s.mapConclusion));
      wrap.appendChild(cc);
    }
    if(halachaVisible(s)){
      var hh = document.createElement('div'); hh.className = 'tb-conclusion tb-halacha';
      var hb = document.createElement('b'); hb.textContent = '📌 למעשה: ';
      hh.appendChild(hb); hh.appendChild(document.createTextNode(s.halacha.text));
      wrap.appendChild(hh);
    }
    container.appendChild(wrap);
  }
  function tbSetupSummaryFlow(s){
    var row = document.getElementById('summaryFlowRow');
    var box = document.getElementById('summaryFlowMap');
    box.hidden = true; box.innerHTML = '';
    row.hidden = !tbSugyaHasRoles(s);
    var wsBtn = document.getElementById('btnSummaryWordSearch'); if(wsBtn) wsBtn.hidden = wsWords(s.id).length < 4;
    if(wsBtn && !wsBtn.hidden) row.hidden = false;
    tbSummarySugya = s;
    tbOgSetupSummary(s);
    tbMiniSetupSummary(s);
  }
  var tbSummarySugya = null;
  // ---------- word search (תפזורת): find this sugya's Aramaic words, clue = their meaning (idea taken from classroom worksheets) ----------
  var WS_SIZE = 10, WS_LETTERS = 'אבגדהוזחטיכלמנסעפצקרשת';
  function wsNorm(t){ return stripNikud(String(t||'')).replace(/[־\s]/g,'').replace(/ך/g,'כ').replace(/ם/g,'מ').replace(/ן/g,'נ').replace(/ף/g,'פ').replace(/ץ/g,'צ'); }
  function wsWords(sugyaId){
    var data = chapterData.get(activeChapterId), dict = (data && data.dictionary) || [], seen = {}, cur = [], older = [];
    dict.forEach(function(w, i){
      var raw = stripNikud(String(w.term||'')).replace(/־/g,'');
      if(!/^[א-ת]{3,8}$/.test(raw) || !w.meaning || String(w.meaning).length > 60) return;
      var mean = wsNorm(w.meaning);
      if(mean.length < 4 || mean.indexOf(wsNorm(raw)) !== -1 || wsNorm(raw).indexOf(mean) !== -1) return; // a clue that gives the word away (or is just the word) teaches nothing
      var key = wsNorm(raw); if(seen[key]) return; seen[key] = 1;
      var entry = {term:w.term, plain:key, meaning:String(w.meaning), idx:i};
      (w.sugya === sugyaId ? cur : older).push(entry);
    });
    var pickOlder = older;
    var chosen = shuffleArr(cur).slice(0, 6);
    if(chosen.length < 6){
      var curIdx = dict.findIndex(function(w){ return w.sugya === sugyaId; });
      var before = pickOlder.filter(function(e){ return curIdx < 0 || e.idx < curIdx; }).slice(-12);
      chosen = chosen.concat(shuffleArr(before).slice(0, 6 - chosen.length));
    }
    return chosen.length >= 4 ? chosen : [];
  }
  function wsBuild(words){
    var N = WS_SIZE, dirs = [[0,1],[1,0]]; // across (read right to left) and down
    for(var attempt = 0; attempt < 60; attempt++){
      var grid = [], placed = [], ok = true;
      for(var r = 0; r < N; r++){ grid.push(new Array(N).fill('')); }
      var order = words.slice().sort(function(a,b){ return b.plain.length - a.plain.length; });
      for(var wi = 0; wi < order.length && ok; wi++){
        var w = order[wi], done = false;
        for(var t = 0; t < 80 && !done; t++){
          var d = dirs[Math.floor(Math.random()*2)], L = w.plain.length;
          var across = d[1] === 1, cells = [];
          var rr0 = across ? Math.floor(Math.random()*N) : Math.floor(Math.random()*(N-L+1));
          var cc0 = across ? Math.floor(Math.random()*(N-L+1)) : Math.floor(Math.random()*N);
          for(var k = 0; k < L; k++){
            // the grid is rendered rtl, so a lower column index is further right: across = read right to left; down = top to bottom
            cells.push(across ? [rr0, cc0+k] : [rr0+k, cc0]);
          }
          var fits = cells.every(function(cc, k){ var v = grid[cc[0]][cc[1]]; return v === '' || v === w.plain[k]; });
          if(!fits) continue;
          cells.forEach(function(cc, k){ grid[cc[0]][cc[1]] = w.plain[k]; });
          placed.push({word:w, cells:cells}); done = true;
        }
        if(!done) ok = false;
      }
      if(ok){
        for(var rr = 0; rr < N; rr++) for(var cc2 = 0; cc2 < N; cc2++) if(grid[rr][cc2] === '') grid[rr][cc2] = WS_LETTERS[Math.floor(Math.random()*WS_LETTERS.length)];
        return {grid:grid, placed:placed};
      }
    }
    return null;
  }
  function openWordSearch(sugyaId){
    var words = wsWords(sugyaId), built = words.length ? wsBuild(words) : null;
    if(!built) return;
    var overlay = document.createElement('div'); overlay.className = 'admin-skip-overlay tb-overlay';
    var box = document.createElement('div'); box.className = 'admin-skip-box tb-overlay-box ws-box';
    var h = document.createElement('h3'); h.textContent = '🔤 תפזורת: מצאו את המילים'; box.appendChild(h);
    var p = document.createElement('p'); p.textContent = 'המילים מופיעות מימין לשמאל או מלמעלה למטה. מי שמצא — לוחץ על האות הראשונה ועל האחרונה. הרמז הוא הפירוש של המילה.'; box.appendChild(p);
    var gridEl = document.createElement('div'); gridEl.className = 'ws-grid'; gridEl.style.gridTemplateColumns = 'repeat(' + WS_SIZE + ', 1fr)';
    var cellEls = [], first = null;
    for(var r = 0; r < WS_SIZE; r++){ cellEls.push([]); for(var c = 0; c < WS_SIZE; c++){
      var b = document.createElement('button'); b.type = 'button'; b.className = 'ws-cell'; b.textContent = built.grid[r][c];
      (function(r, c, b){ b.addEventListener('click', function(){
        if(!first){ first = [r, c]; b.classList.add('ws-sel'); return; }
        var f = first; first = null; cellEls[f[0]][f[1]].classList.remove('ws-sel');
        built.placed.forEach(function(pl){
          if(pl.found) return;
          var a = pl.cells[0], z = pl.cells[pl.cells.length-1];
          var hit = (a[0]===f[0]&&a[1]===f[1]&&z[0]===r&&z[1]===c) || (z[0]===f[0]&&z[1]===f[1]&&a[0]===r&&a[1]===c);
          if(hit){ pl.found = true; pl.cells.forEach(function(cc){ cellEls[cc[0]][cc[1]].classList.add('ws-found'); }); pl.li.classList.add('ws-done'); pl.li.textContent = '✓ ' + pl.word.term + ' — ' + pl.word.meaning; check(); }
        });
      }); })(r, c, b);
      cellEls[r].push(b); gridEl.appendChild(b);
    } }
    box.appendChild(gridEl);
    var ul = document.createElement('ul'); ul.className = 'ws-list';
    built.placed.slice().sort(function(a,b){ return a.word.idx - b.word.idx; }).forEach(function(pl){
      var li = document.createElement('li'); li.textContent = '❓ ' + pl.word.meaning; pl.li = li; ul.appendChild(li);
    });
    box.appendChild(ul);
    var msg = document.createElement('div'); msg.className = 'banner great'; msg.hidden = true; msg.textContent = '🎉 מצאתם את כל המילים!'; box.appendChild(msg);
    function check(){ if(built.placed.every(function(pl){ return pl.found; })) msg.hidden = false; }
    var close = document.createElement('button'); close.type = 'button'; close.className = 'btn btn-primary'; close.textContent = 'סגירה';
    close.addEventListener('click', function(){ overlay.remove(); }); box.appendChild(close);
    overlay.appendChild(box); document.body.appendChild(overlay);
  }
  document.getElementById('btnSummaryWordSearch').addEventListener('click', function(){ if(currentSugya) openWordSearch(currentSugya.id); });
  document.getElementById('btnSummaryFlow').addEventListener('click', function(){
    var box = document.getElementById('summaryFlowMap');
    if(!box.hidden){ box.hidden = true; return; }
    if(tbSummarySugya){ tbRenderFlowMap(box, tbSummarySugya); box.hidden = false; }
  });

  // ---- "order the sugya" game: rebuild the flow of an argument from the plain-Hebrew step labels (practice only) ----
  var TB_OG_HINTS = {
    makor:'כאן מביאים את הדברים שעליהם הדיון בנוי — משנה, ברייתא או דברי חכם. מקור בא לפני מה שמגיב אליו.',
    sheela:'כאן הגמרא שואלת על משהו שנאמר קודם — שאלה באה אחרי שיש על מה לשאול.',
    kushya:'קושיה באה רק אחרי שהוצג מה שמקשים עליו.',
    terutz:'תירוץ בא מיד אחרי הקושיה או השאלה שהוא עונה עליה.',
    raaya:'הוכחה באה אחרי הדעה שהיא אמורה לחזק.',
    dchiya:'דחייה באה אחרי ההוכחה או ההשוואה שהיא דוחה.',
    siyum:'הסיום נשאר לסוף — אחרי שכל הדיון כבר נאמר.'
  };
  function tbOgKey(){ return pKey('gemaraOrderGameDone'); }
  function tbOgDoneMap(){
    try{
      var m = JSON.parse(localStorage.getItem(tbOgKey()) || '{}');
      return (m && typeof m === 'object') ? m : {};
    }catch(e){ return {}; }
  }
  function tbOgIsDone(id){ return !!tbOgDoneMap()[id]; }
  function tbOgMarkDone(id){
    try{ var m = tbOgDoneMap(); m[id] = 1; localStorage.setItem(tbOgKey(), JSON.stringify(m)); }catch(e){}
  }
  // the playable cards of a sugya: tagged steps that have a plain-Hebrew label (consecutive identical labels merged)
  function tbOgNodes(s){
    var out = [], prev = null;
    ((s && s.steps) || []).forEach(function(stp, si){
      if(!stp.role || !stp.roleLabel){ prev = null; return; }
      if(stp.roleLabel === prev) return;
      prev = stp.roleLabel;
      out.push({role:stp.role, role2:stp.role2 || '', label:stp.roleLabel, text:stp.text, idx:si});
    });
    return out;
  }
  function tbOgPlayable(s){ return tbOgNodes(s).length >= 3; }
  function tbOgShort(txt){
    var w = String(txt).replace(/[״"]/g, '').split(/\s+/);
    return w.length > 8 ? w.slice(0, 8).join(' ') + ' …' : w.join(' ');
  }
  function tbOgHint(nodes, k){
    var nd = nodes[k], prev = k > 0 ? nodes[k-1] : null;
    if(prev && (nd.role === 'makor' || prev.role === nd.role)){
      return 'זה השלב שבא מיד אחרי ״' + tbOgShort(prev.label) + '״ — מה ממשיך אותו?';
    }
    return TB_OG_HINTS[nd.role] || '';
  }
  function tbOgEl(tag, cls, txt){
    var e = document.createElement(tag);
    if(cls) e.className = cls;
    if(txt != null) e.textContent = txt;
    return e;
  }
  // mounts one round of the game inside `box`; onClose() clears the host, onDone(id) fires when the child solves it
  function tbOgMount(box, s, onClose, onDone){
    var gen = (box.__tbOgGen || 0) + 1;
    box.__tbOgGen = gen;
    var all = tbOgNodes(s), st = null, timer = null, lastWin = '';
    function alive(){ return box.__tbOgGen === gen; }
    function begin(){
      if(timer){ clearTimeout(timer); timer = null; }
      var n = all.length, picked = all, windowed = false;
      if(n > 6){
        windowed = true;
        var size, start, key, tries = 0;
        do{
          size = 5 + Math.floor(Math.random() * 2);
          start = Math.floor(Math.random() * (n - size + 1));
          key = start + ':' + size; tries++;
        }while(key === lastWin && tries < 12);
        lastWin = key;
        picked = all.slice(start, start + size);
      }
      var idx = picked.map(function(_, i){ return i; }), order, guard = 0;
      do{ order = shuffleArr(idx.slice()); guard++; }
      while(guard < 60 && order.every(function(v, i){ return v === i; }));
      st = {nodes:picked, windowed:windowed, total:n,
            slots:picked.map(function(){ return -1; }), locked:picked.map(function(){ return false; }),
            bad:[], order:order, fails:0, busy:false, mode:'play', banner:null, shown:false};
    }
    function destroy(){
      if(timer){ clearTimeout(timer); timer = null; }
      box.__tbOgGen = (box.__tbOgGen || 0) + 1;
    }
    function lockedCount(){ return st.locked.filter(function(v){ return v; }).length; }
    function place(ci){
      if(st.busy || st.mode !== 'play') return;
      var k = st.slots.indexOf(-1);
      if(k < 0) return;
      st.slots[k] = ci;
      render(st.slots.indexOf(-1) < 0 ? 'check' : 'pool');
    }
    function unplace(k){
      if(st.busy || st.mode !== 'play' || st.locked[k] || st.slots[k] < 0) return;
      st.slots[k] = -1;
      render('pool');
    }
    function check(){
      if(st.busy || st.mode !== 'play') return;
      if(st.slots.some(function(ci){ return ci < 0; })) return;
      var wrong = [];
      st.slots.forEach(function(ci, k){
        if(st.locked[k]) return;
        if(ci === k) st.locked[k] = true; else wrong.push(k);
      });
      if(!wrong.length){ finish(false); return; }
      st.fails++;
      st.bad = wrong; st.busy = true;
      st.banner = {kind:'retry', text:'הכרטיסים הכתומים לא במקום הנכון — הם חוזרים לרשימה…'};
      render('none');
      var firstWrong = wrong[0];
      timer = setTimeout(function(){
        timer = null;
        if(!alive()) return;
        wrong.forEach(function(k){ st.slots[k] = -1; });
        st.bad = []; st.busy = false;
        var c = lockedCount();
        var msg = (c > 0 ? ('✅ ' + c + ' מתוך ' + st.nodes.length + ' שלבים במקומם והם ננעלו. ') : 'עדיין לא. ')
                + 'רמז לשלב ' + (firstWrong + 1) + ': ' + tbOgHint(st.nodes, firstWrong);
        if(st.fails >= 3) msg += ' אפשר להמשיך לנסות, או ללחוץ ״הראו לי את הפתרון״.';
        st.banner = {kind:'good', text:msg};
        render('pool');
      }, 1300);
    }
    function finish(shown){
      st.mode = 'reveal'; st.shown = !!shown; st.busy = false;
      if(shown){
        st.banner = {kind:'good', text:'זה הסדר הנכון. שימו לב איך כל מהלך נשען על הקודם לו — ונסו שוב מתי שתרצו.'};
      } else if(st.fails === 0){
        st.banner = {kind:'great', text:'🏆 מצוין! סידרתם את כל השלבים נכון בניסיון הראשון — אתם מבינים איך הדיון בנוי.'};
      } else {
        st.banner = {kind:'great', text:'👏 יפה מאוד! הסידור נכון. שימו לב איך כל מהלך נשען על הקודם לו.'};
      }
      if(!shown){ tbOgMarkDone(s.id); all.forEach(function(nd){ tbRsrsRegister(s.id, nd.idx, true); }); if(onDone) onDone(s.id); }
      render('none');
    }
    function render(focus){
      if(!alive()) return;
      box.innerHTML = '';
      var wrap = tbOgEl('div', 'tb-og');
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('aria-label', 'משחק: סדרו את הסוגיה');
      var head = tbOgEl('div', 'tb-og-head');
      head.appendChild(tbOgEl('h3', 'tb-og-title', '🧩 סדרו את הסוגיה'));
      var close = tbOgEl('button', 'btn btn-ghost tb-og-close', '✕ סגירה');
      close.type = 'button'; close.setAttribute('aria-label', 'סגירת המשחק');
      close.addEventListener('click', function(){ destroy(); if(onClose) onClose(); });
      head.appendChild(close);
      wrap.appendChild(head);
      wrap.appendChild(tbOgEl('div', 'tb-og-sub', tbSugyaTitle(s.id)));
      var N = st.nodes.length;
      var part = st.windowed ? (' (קטע של ' + N + ' שלבים מתוך ' + st.total + ')') : '';
      if(st.mode === 'play'){
        wrap.appendChild(tbOgEl('p', 'tb-og-note', st.windowed
          ? ('החלקים האלה באים אחד אחרי השני בסוגיה' + part + '. בכל משחק מקבלים קטע אחר.')
          : 'כל השלבים האלה שייכים לאותה סוגיה — סדרו אותם לפי הסדר שבו הדיון מתפתח.'));
        wrap.appendChild(tbOgEl('p', 'tb-og-note', 'הקישו על כרטיס כדי להניח אותו בשלב הבא, ועל כרטיס שהונח כדי להחזיר אותו. כשהכול מלא — לחצו ״בדיקה״.'));
        var slotsEl = tbOgEl('div', 'tb-og-slots');
        slotsEl.setAttribute('role', 'list');
        st.slots.forEach(function(ci, k){
          var isLocked = st.locked[k], isBad = st.bad.indexOf(k) >= 0;
          var row = tbOgEl('div', 'tb-og-slot' + (ci >= 0 ? ' filled' : '') + (isLocked ? ' ok' : '') + (isBad ? ' bad' : ''));
          row.setAttribute('role', 'listitem');
          row.appendChild(tbOgEl('div', 'tb-og-num', String(k + 1)));
          var drop;
          if(ci < 0){
            drop = tbOgEl('div', 'tb-og-drop', 'מקום פנוי');
          } else if(isLocked){
            drop = tbOgEl('div', 'tb-og-drop', st.nodes[ci].label);
            drop.appendChild(tbOgEl('span', 'tb-og-tick', '✓'));
            drop.setAttribute('aria-label', 'שלב ' + (k + 1) + ' במקומו: ' + st.nodes[ci].label);
          } else {
            drop = tbOgEl('button', 'tb-og-drop', st.nodes[ci].label);
            drop.type = 'button';
            drop.setAttribute('aria-label', 'שלב ' + (k + 1) + ': ' + st.nodes[ci].label + ' — הקישו כדי להחזיר לרשימה');
            drop.disabled = st.busy;
            drop.addEventListener('click', function(){ unplace(k); });
          }
          row.appendChild(drop);
          slotsEl.appendChild(row);
        });
        wrap.appendChild(slotsEl);
        var pool = tbOgEl('div', 'tb-og-pool');
        pool.setAttribute('aria-label', 'כרטיסים שעוד לא הונחו');
        var left = st.order.filter(function(ci){ return st.slots.indexOf(ci) < 0; });
        if(!left.length) pool.appendChild(tbOgEl('div', 'tb-og-empty', 'כל הכרטיסים הונחו — אפשר לבדוק.'));
        left.forEach(function(ci){
          var c = tbOgEl('button', 'tb-og-card', st.nodes[ci].label);
          c.type = 'button'; c.disabled = st.busy;
          c.addEventListener('click', function(){ place(ci); });
          pool.appendChild(c);
        });
        wrap.appendChild(pool);
        var acts = tbOgEl('div', 'btn-row');
        var chk = tbOgEl('button', 'btn btn-primary tb-og-check', '✔ בדיקה');
        chk.type = 'button'; chk.setAttribute('aria-label', 'בדיקת הסידור');
        chk.disabled = st.busy || st.slots.some(function(ci){ return ci < 0; });
        chk.addEventListener('click', check);
        acts.appendChild(chk);
        if(st.fails >= 3){
          var sol = tbOgEl('button', 'btn btn-ghost tb-og-solution', '🔍 הראו לי את הפתרון');
          sol.type = 'button'; sol.disabled = st.busy;
          sol.addEventListener('click', function(){ finish(true); });
          acts.appendChild(sol);
        }
        wrap.appendChild(acts);
      }
      if(st.banner){
        var ban = tbOgEl('div', 'banner ' + st.banner.kind, st.banner.text);
        ban.setAttribute('aria-live', 'polite');
        wrap.appendChild(ban);
      }
      if(st.mode === 'reveal'){
        wrap.appendChild(tbOgEl('p', 'tb-og-note', 'הסדר הנכון, עם המהלך שהגמרא עושה בכל שלב' + part + ':'));
        var flow = tbOgEl('div', 'tb-flow');
        st.nodes.forEach(function(nd){
          var R = TB_ROLES[nd.role];
          var node = tbOgEl('div', 'tb-node');
          node.style.setProperty('--tb-c', R.color);
          node.appendChild(tbOgEl('div', 'tb-dot', R.icon));
          var body = tbOgEl('div', 'tb-node-body');
          body.appendChild(tbOgEl('b', null, R.name + (nd.role2 ? (' + ' + TB_ROLES[nd.role2].name) : '')));
          body.appendChild(tbOgEl('span', 'tb-label', nd.label));
          body.appendChild(tbOgEl('span', 'tb-aram', 'בגמרא: ' + tbFirstWords(nd.text, 7)));
          node.appendChild(body);
          flow.appendChild(node);
        });
        wrap.appendChild(flow);
        var acts2 = tbOgEl('div', 'btn-row');
        var again = tbOgEl('button', 'btn btn-primary tb-og-again', '🔁 שחקו שוב');
        again.type = 'button';
        again.addEventListener('click', function(){ begin(); render('pool'); });
        var fin = tbOgEl('button', 'btn btn-ghost', 'סגירה');
        fin.type = 'button';
        fin.addEventListener('click', function(){ destroy(); if(onClose) onClose(); });
        acts2.appendChild(again); acts2.appendChild(fin);
        wrap.appendChild(acts2);
      }
      box.appendChild(wrap);
      try{
        var f = null;
        if(focus === 'pool') f = box.querySelector('.tb-og-card');
        else if(focus === 'check') f = box.querySelector('.tb-og-check');
        if(!f && (focus === 'pool' || focus === 'check')) f = box.querySelector('.tb-og-check');
        if(f && !f.disabled) f.focus({preventScroll:true});
      }catch(e){}
    }
    begin();
    render('pool');
    return {destroy:destroy};
  }
  // entry 1: inside an open map in the toolbox (the map is hidden while the game runs, since it shows the answer)
  function tbOgAttach(body, s, cardBtn){
    if(!tbOgPlayable(s)) return;
    var mapEl = body.querySelector('.tb-map');
    var row = tbOgEl('div', 'tb-og-entry');
    var btn = tbOgEl('button', 'btn btn-primary tb-og-btn', '');
    btn.type = 'button'; btn.setAttribute('aria-expanded', 'false');
    function label(){ btn.textContent = '🧩 סדרו את הסוגיה' + (tbOgIsDone(s.id) ? ' ✓' : ''); }
    label();
    row.appendChild(btn);
    row.appendChild(tbOgEl('span', 'tb-og-tip', 'משחק קצר: מסדרים מחדש את שלבי הדיון — בלי להציץ במפה.'));
    var gbox = document.createElement('div'); gbox.hidden = true;
    body.insertBefore(gbox, body.firstChild);
    body.insertBefore(row, gbox);
    function closeGame(){
      gbox.hidden = true; gbox.innerHTML = '';
      if(mapEl) mapEl.hidden = false;
      btn.setAttribute('aria-expanded', 'false');
    }
    btn.addEventListener('click', function(){
      if(!gbox.hidden){ gbox.__tbOgGen = (gbox.__tbOgGen || 0) + 1; closeGame(); return; }
      if(mapEl) mapEl.hidden = true;
      gbox.hidden = false; btn.setAttribute('aria-expanded', 'true');
      tbOgMount(gbox, s, closeGame, function(){
        label();
        if(cardBtn){
          var sp = cardBtn.querySelector('.meta span');
          if(sp && sp.textContent.indexOf('🧩') < 0) sp.textContent += ' · 🧩 ✓';
        }
      });
      try{ gbox.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
    });
  }
  // entry 2: on the summary screen right after finishing a tagged sugya
  function tbOgSetupSummary(s){
    var btn = document.getElementById('btnSummaryOrder');
    var box = document.getElementById('summaryOrderGame');
    box.__tbOgGen = (box.__tbOgGen || 0) + 1;
    box.hidden = true; box.innerHTML = '';
    var ok = tbOgPlayable(s);
    btn.hidden = !ok;
    btn.textContent = '🧩 סדרו את הסוגיה' + (ok && tbOgIsDone(s.id) ? ' ✓' : '');
    btn.setAttribute('aria-expanded', 'false');
  }
  document.getElementById('btnSummaryOrder').addEventListener('click', function(){
    var btn = this, s = tbSummarySugya, box = document.getElementById('summaryOrderGame');
    if(!s) return;
    function closeGame(){ box.hidden = true; box.innerHTML = ''; btn.setAttribute('aria-expanded', 'false'); }
    if(!box.hidden){ box.__tbOgGen = (box.__tbOgGen || 0) + 1; closeGame(); return; }
    document.getElementById('summaryFlowMap').hidden = true;
    box.hidden = false; btn.setAttribute('aria-expanded', 'true');
    tbOgMount(box, s, closeGame, function(){ btn.textContent = '🧩 סדרו את הסוגיה ✓'; });
    try{ box.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
  });
  // opening the flow map (it shows the answer) closes a running game
  document.getElementById('btnSummaryFlow').addEventListener('click', function(){
    var fm = document.getElementById('summaryFlowMap'), box = document.getElementById('summaryOrderGame');
    if(!fm.hidden && !box.hidden){
      box.__tbOgGen = (box.__tbOgGen || 0) + 1;
      box.hidden = true; box.innerHTML = '';
      document.getElementById('btnSummaryOrder').setAttribute('aria-expanded', 'false');
    }
  });

  // ---- mini games: "find the dispute", "who said it?" and spaced review of the sugya moves (practice only: no mastery, no coins) ----
  function tbMiniKey(){ return pKey('gemaraMiniStarsV1'); }
  function tbMiniMap(){
    try{ var m = JSON.parse(localStorage.getItem(tbMiniKey()) || '{}'); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }catch(e){ return {}; }
  }
  function tbMiniStarsOf(k){ return tbMiniMap()[k] || 0; }
  function tbStarsText(n){ return n > 0 ? ' ' + '⭐'.repeat(n) : ''; }
  function tbMiniAward(k, correct, total){
    var ratio = total ? correct / total : 0;
    var stars = correct === 0 ? 0 : (ratio >= 0.9 ? 3 : (ratio >= 0.6 ? 2 : 1));
    if(stars > 0){
      var m = tbMiniMap();
      if((m[k] || 0) < stars){ m[k] = stars; try{ localStorage.setItem(tbMiniKey(), JSON.stringify(m)); }catch(e){} }
    }
    logActiveDay(); saveMeta(); renderTop();
    return stars;
  }
  // generic multiple-choice runner. question = {prompt, quote?, source?, choices:[correct first, ...wrong], why?}
  function tbQuizRun(box, o){
    var gen = (box.__tbQGen || 0) + 1;
    box.__tbQGen = gen;
    var qs = o.questions, i = 0, ok = 0;
    function alive(){ return box.__tbQGen === gen; }
    function frame(){
      box.innerHTML = '';
      var wrap = tbOgEl('div', 'tb-og');
      var hd = tbOgEl('div', 'tb-og-head');
      hd.appendChild(tbOgEl('h3', 'tb-og-title', o.title));
      var close = tbOgEl('button', 'btn btn-ghost tb-og-close', '✕ סגירה');
      close.type = 'button';
      close.addEventListener('click', function(){ box.__tbQGen = (box.__tbQGen || 0) + 1; o.onClose(); });
      hd.appendChild(close);
      wrap.appendChild(hd);
      if(o.sub) wrap.appendChild(tbOgEl('div', 'tb-og-sub', o.sub));
      box.appendChild(wrap);
      return wrap;
    }
    function render(){
      if(!alive()) return;
      var q = qs[i], wrap = frame(), answered = false;
      wrap.appendChild(tbOgEl('p', 'tb-og-note', 'שאלה ' + (i + 1) + ' מתוך ' + qs.length));
      if(q.quote){
        wrap.appendChild(tbOgEl('div', 'tb-mini-quote', q.quote));
        if(q.source) wrap.appendChild(tbOgEl('div', 'tb-og-sub', q.source));
      }
      wrap.appendChild(tbOgEl('h3', 'tb-mini-prompt', q.prompt));
      var opts = shuffleArr(q.choices.map(function(t, k){ return {t:t, ok:k === 0}; }));
      var grid = tbOgEl('div', 'choice-grid');
      var banner = tbOgEl('div', 'banner');
      banner.hidden = true; banner.setAttribute('aria-live', 'polite');
      var next = tbOgEl('button', 'btn btn-primary', i === qs.length - 1 ? 'לתוצאה ←' : 'הבא ←');
      next.type = 'button'; next.hidden = true;
      opts.forEach(function(op){
        var b = tbOgEl('button', 'choice', op.t);
        b.type = 'button';
        b.addEventListener('click', function(){
          if(answered || !alive()) return;
          answered = true;
          if(op.ok) ok++;
          if(q.onAnswer){ try{ q.onAnswer(op.ok); }catch(e){} }
          Array.prototype.forEach.call(grid.children, function(btn, k){
            btn.disabled = true;
            if(opts[k].ok) btn.classList.add('correct'); else if(opts[k] === op) btn.classList.add('wrong');
          });
          banner.hidden = false;
          banner.className = 'banner ' + (op.ok ? 'great' : 'good');
          banner.textContent = (op.ok ? '✅ נכון!' : 'כמעט — התשובה הנכונה מסומנת.') + (q.why ? ' ' + q.why : '');
          next.hidden = false;
          try{ next.focus(); }catch(e){}
        });
        grid.appendChild(b);
      });
      wrap.appendChild(grid);
      wrap.appendChild(banner);
      var row = tbOgEl('div', 'btn-row');
      row.appendChild(next);
      wrap.appendChild(row);
      next.addEventListener('click', function(){
        if(!alive()) return;
        if(i < qs.length - 1){ i++; render(); } else result();
      });
    }
    function result(){
      var stars = o.onFinish ? o.onFinish(ok, qs.length) : 0;
      var wrap = frame();
      var good = ok >= qs.length - (qs.length > 3 ? 1 : 0) && ok > 0;
      var ban = tbOgEl('div', 'banner ' + (good ? 'great' : 'good'),
        'ענית נכון על ' + ok + ' מתוך ' + qs.length + '.' + tbStarsText(stars) + (good ? ' כל הכבוד!' : ' אפשר לנסות שוב ולשפר.'));
      wrap.appendChild(ban);
      var row = tbOgEl('div', 'btn-row');
      if(o.rebuild){
        var again = tbOgEl('button', 'btn btn-primary', '🔁 שחקו שוב');
        again.type = 'button';
        again.addEventListener('click', function(){
          if(!alive()) return;
          var nq = o.rebuild();
          if(nq && nq.length){ qs = nq; i = 0; ok = 0; render(); }
        });
        row.appendChild(again);
      }
      var fin = tbOgEl('button', 'btn btn-ghost', 'סגירה');
      fin.type = 'button';
      fin.addEventListener('click', function(){ box.__tbQGen = (box.__tbQGen || 0) + 1; o.onClose(); });
      row.appendChild(fin);
      wrap.appendChild(row);
    }
    render();
  }

  // ---- "where am I" map inside the sugya stages: finished steps are revealed, the current one is marked, the rest stay hidden ----
  var tbWhereOpen = false;
  function tbWhereNodes(s){
    var nodes = [], map = [], prevKey = null;
    s.steps.forEach(function(st, i){
      var key = st.text + '|' + (st.role || '') + '|' + (st.role2 || '');
      if(key !== prevKey){ nodes.push({step:st, first:i}); prevKey = key; }
      map[i] = nodes.length - 1;
    });
    return {nodes:nodes, map:map};
  }
  function tbRenderWhere(){
    var box = document.getElementById('sugyaWhereBox'), btn = document.getElementById('btnSugyaWhere');
    btn.setAttribute('aria-expanded', tbWhereOpen ? 'true' : 'false');
    box.hidden = !tbWhereOpen;
    var bn = document.getElementById('sugyaBridge');
    if(currentSugya && (currentSugya.prevLink || currentSugya.bridge)) bn.hidden = tbWhereOpen && !!currentSugya.prevLink; // the map shows the same link
    if(!tbWhereOpen || !currentSugya){ return; }
    var m = tbWhereNodes(currentSugya), cur = m.map[sugyaIdx];
    box.innerHTML = '';
    var wrap = tbOgEl('div', 'tb-map');
    wrap.appendChild(tbOgEl('h3', 'tb-map-title', '🗺️ מפת הסוגיה — ' + tbSugyaTitle(currentSugya.id)));
    var daf = tbSugyaDaf(currentSugya);
    if(daf) wrap.appendChild(tbOgEl('div', 'tb-map-daf', daf));
    wrap.appendChild(tbContextBlock(currentSugya, false));
    wrap.appendChild(tbOgEl('p', 'tb-howto', 'אתם בשלב ' + (cur + 1) + ' מתוך ' + m.nodes.length + '. שלבים שכבר עברתם נחשפים במפה; את הבאים תגלו תוך כדי לימוד.'));
    var flow = tbOgEl('div', 'tb-flow');
    m.nodes.forEach(function(n, k){
      var st = n.step, R = st.role && TB_ROLES[st.role];
      var node = tbOgEl('div', 'tb-node' + (k === cur ? ' is-here' : (k > cur ? ' is-future' : '')));
      if(R) node.style.setProperty('--tb-c', R.color);
      node.appendChild(tbOgEl('div', 'tb-dot', k > cur || !R ? '❔' : R.icon));
      var body = tbOgEl('div', 'tb-node-body');
      if(k === cur) body.appendChild(tbOgEl('b', '', '▶ אתם כאן'));
      else if(k > cur) body.appendChild(tbOgEl('b', '', 'שלב ' + (k + 1) + ' — עוד לא נחשף'));
      else{
        body.appendChild(tbOgEl('b', '', '✓ ' + (R ? R.name : 'שלב ' + (k + 1))));
        body.appendChild(tbOgEl('span', '', st.roleLabel || tbFirstWords(st.text, 7)));
      }
      node.appendChild(body);
      flow.appendChild(node);
    });
    wrap.appendChild(flow);
    box.appendChild(wrap);
  }
  document.getElementById('btnSugyaWhere').addEventListener('click', function(){ tbWhereOpen = !tbWhereOpen; tbRenderWhere(); });

  // ---- toolbox challenge stage: short role questions on THIS sugya, after its content (practice only, no stars/coins) ----
  function tbSugyaChallengeQuestions(s){
    var seen = {}, cands = [];
    shuffleArr(s.steps.slice()).forEach(function(st){
      if(!st.role || !st.roleCue || seen[st.role]) return;
      seen[st.role] = 1; cands.push(st);
    });
    return cands.slice(0, 3).map(function(st){
      return {prompt:'איזה מהלך מסמנות המילים האלה?', quote:'״' + st.roleCue + '״', source:tbSugyaTitle(s.id),
        choices:[tbRoleLabel(st.role)].concat(shuffleArr(TB_ORDER.filter(function(r){ return r !== st.role; })).slice(0, 3).map(tbRoleLabel)),
        why:(st.roleWhy || '')};
    });
  }
  function startSugyaTools(s, done){
    var qs = tbSugyaChallengeQuestions(s);
    if(qs.length < 2){ done(); return; }
    var box = document.getElementById('sugyaToolsBox');
    show('sugya-tools');
    tbQuizRun(box, {
      title:'🧰 אתגר ארגז הכלים', sub:tbSugyaTitle(s.id), questions:qs,
      onClose:function(){ box.innerHTML = ''; done(); },
      rebuild:function(){ return tbSugyaChallengeQuestions(s); },
      onFinish:function(){ return 0; }
    });
  }

  // ---------- animated intro: the mishna first, then the Gemara that explains it ----------
  var introDone = null, introTimers = [];
  function introClear(){ introTimers.forEach(clearTimeout); introTimers = []; }
  function introShowAll(){ introClear(); document.querySelectorAll('#introStage .reveal').forEach(function(el){ el.classList.add('show'); }); }
  function startSugyaIntro(s, done){
    var mc = s && s.mishnaCtx;
    if(!mc || !mc.quote){ done(); return; }
    introDone = done;
    document.getElementById('introTitle').textContent = tbSugyaTitle(s.id);
    document.getElementById('introRef').textContent = '📜 המשנה' + (mc.halacha ? ' (משנה ' + mc.halacha + ')' : '');
    document.getElementById('introQuote').textContent = displayText('״' + mc.quote + '״');
    document.getElementById('introNote').textContent = mc.note || '';
    var link = s.prevLink || s.bridge;
    document.getElementById('introNext').textContent = (link ? link + ' ' : '') + 'עכשיו הגמרא נכנסת לדיון — נלמד אותה שלב אחר שלב, ונזהה בכל שלב מה היא עושה.';
    var shape = document.getElementById('introShape');
    if(shape){
      var seq = (s.steps || []).filter(function(st){ return st.role && TB_ROLES[st.role]; });
      shape.replaceChildren();
      if(seq.length >= 3){
        var lab = document.createElement('div'); lab.className = 'intro-shape-label'; lab.textContent = '🗺️ ככה בנויה הסוגיה — עוד לא יודעים מה בכל שלב, נגלה בדרך:'; shape.appendChild(lab);
        var row = document.createElement('div'); row.className = 'intro-shape-row';
        seq.forEach(function(st, i){
          var R = TB_ROLES[st.role], chip = document.createElement('span'); chip.className = 'intro-chip'; chip.style.setProperty('--tb-c', R.color); chip.textContent = R.icon + ' ' + R.name;
          row.appendChild(chip);
          if(i < seq.length - 1){ var ar = document.createElement('span'); ar.className = 'intro-chip-arrow'; ar.textContent = '←'; ar.setAttribute('aria-hidden', 'true'); row.appendChild(ar); }
        });
        shape.appendChild(row); shape.hidden = false;
      } else shape.hidden = true;
    }
    introClear();
    var els = document.querySelectorAll('#introStage .reveal');
    els.forEach(function(el){ el.classList.remove('show'); });
    show('sugya-intro');
    var reduce = false; try{ reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; }catch(e){}
    if(reduce){ introShowAll(); return; }
    var delays = [150, 1100, 3000, 4600];
    els.forEach(function(el){ introTimers.push(setTimeout(function(){ el.classList.add('show'); }, delays[Number(el.dataset.r) || 0])); });
  }
  document.getElementById('btnIntroSkipAnim').addEventListener('click', introShowAll);
  document.getElementById('btnIntroGo').addEventListener('click', function(){
    introClear();
    var cb = introDone; introDone = null;
    if(cb) cb();
  });

  // ---------- insight stage: "what is the discussion about?" / "what is the difference?" (data: sugya.insight) ----------
  // "complete the conclusion": the sugya's one-line conclusion is cut at a natural break; the learner picks the true ending
  function tbClozeSplit(text){
    var t = String(text || '').trim(), words = t.split(/\s+/);
    if(words.length < 9) return null;
    var best = null, mid = t.length * 0.5, re = /(?:;|,| — | – )\s*/g, m;
    while((m = re.exec(t))){
      var head = t.slice(0, m.index + (m[0].trim() === '—' || m[0].trim() === '–' ? 0 : 1)).trim(), tail = t.slice(m.index + m[0].length).trim();
      if(head.split(/\s+/).length < 4 || tail.split(/\s+/).length < 4) continue;
      if((head.match(/\(/g) || []).length !== (head.match(/\)/g) || []).length || (head.match(/״/g) || []).length % 2) continue; // never cut inside a bracket or a quotation
      if(!best || Math.abs(m.index - mid) < Math.abs(best.at - mid)) best = {at:m.index, head:head.replace(/[;,]$/, ''), tail:tail};
    }
    return best;
  }
  function tbClozeQuestion(s){
    var sp = tbClozeSplit(s && s.mapConclusion);
    if(!sp) return null;
    var ch = tbChapterOfSugya(s.id), data = ch && chapterData.get(ch.id), pool = [];
    if(data) Object.keys(data.sugyas).forEach(function(id){
      var o = data.sugyas[id]; if(id === s.id) return;
      var x = tbClozeSplit(o.mapConclusion);
      if(x && x.tail !== sp.tail && x.tail.length > sp.tail.length * 0.6 && x.tail.length < sp.tail.length * 1.6) pool.push(x.tail);
    });
    var wrong = shuffleArr(pool.filter(function(t, i, a){ return a.indexOf(t) === i; })).slice(0, 3);
    if(wrong.length < 3) return null;
    return {prompt:'השלימו את מסקנת הגמרא:', quote:sp.head + ' …', choices:[sp.tail].concat(wrong), why:'בסיכום: ' + s.mapConclusion};
  }
  function startSugyaInsight(s, done){
    var ins = s && s.insight, qs = [];
    if(ins && ins.topic && ins.topic.correct && Array.isArray(ins.topic.wrong)){
      qs.push({prompt:'על מה הגמרא דנה בסוגיה הזאת?', choices:[ins.topic.correct].concat(ins.topic.wrong), why: s.mapConclusion ? 'בסיכום: ' + s.mapConclusion : ''});
    }
    if(ins && ins.diff && ins.diff.q && ins.diff.correct && Array.isArray(ins.diff.wrong)){
      qs.push({prompt:ins.diff.q, choices:[ins.diff.correct].concat(ins.diff.wrong), why:''});
    }
    var cloze = tbClozeQuestion(s);
    if(cloze) qs.push(cloze);
    if(!qs.length){ done(); return; }
    var box = document.getElementById('sugyaInsightBox');
    show('sugya-insight');
    tbQuizRun(box, {
      title:'🧠 הבנת הסוגיה', sub:tbSugyaTitle(s.id), questions:qs,
      onClose:function(){ box.innerHTML = ''; done(); },
      onFinish:function(){ return 0; }
    });
  }

  // ---------- build the sugya map yourself: pick what happened at each step, the map builds in front of you ----------
  var buildDone = null;
  function startSugyaBuild(s, done){
    var m = tbWhereNodes(s);
    var nodes = m.nodes.filter(function(n){ return n.step.role && n.step.roleLabel; });
    var labels = nodes.map(function(n){ return n.step.roleLabel; });
    if(nodes.length < 3 || new Set(labels).size < 3){ done(); return; }
    buildDone = done;
    var flow = document.getElementById('buildFlow'), ask = document.getElementById('buildAsk');
    var prompt = document.getElementById('buildPrompt'), choices = document.getElementById('buildChoices'), banner = document.getElementById('buildBanner');
    var cont = document.getElementById('btnBuildContinue');
    document.getElementById('buildTitle').textContent = 'בונים את המפה: ' + tbSugyaTitle(s.id);
    flow.innerHTML = ''; cont.hidden = true; document.getElementById('buildDone').hidden = true; ask.hidden = false; banner.hidden = true;
    var k = 0;
    function addNode(n, pending){
      var st = n.step, R = TB_ROLES[st.role];
      var node = document.createElement('div'); node.className = 'tb-node build-node' + (pending ? ' is-future' : ' build-pop');
      node.style.setProperty('--tb-c', R.color);
      var dot = document.createElement('div'); dot.className = 'tb-dot'; dot.textContent = pending ? '❔' : R.icon;
      var body = document.createElement('div'); body.className = 'tb-node-body';
      if(pending){ var q = document.createElement('b'); q.textContent = 'מה קורה כאן?'; body.appendChild(q); }
      else {
        var b = document.createElement('b'); b.textContent = R.name; body.appendChild(b);
        var sp = document.createElement('span'); sp.textContent = st.roleLabel; body.appendChild(sp);
      }
      node.appendChild(dot); node.appendChild(body);
      return node;
    }
    function nextQuestion(){
      if(k >= nodes.length){
        ask.hidden = true; document.getElementById('buildDone').hidden = false; cont.hidden = false;
        try{ cont.focus(); }catch(e){}
        return;
      }
      var n = nodes[k], st = n.step;
      var slot = addNode(n, true); flow.appendChild(slot);
      prompt.textContent = 'שלב ' + (k + 1) + ' מתוך ' + nodes.length + ': ' + tbFirstWords(st.text, 8);
      var others = shuffleArr(labels.filter(function(l){ return l !== st.roleLabel; }).filter(function(l, i, a){ return a.indexOf(l) === i; })).slice(0, 2);
      var opts = shuffleArr([st.roleLabel].concat(others));
      choices.innerHTML = ''; banner.hidden = true;
      opts.forEach(function(text){
        var b = document.createElement('button'); b.type = 'button'; b.className = 'choice'; b.textContent = text;
        b.addEventListener('click', function(){
          if(b.disabled) return;
          if(text === st.roleLabel){
            Array.prototype.forEach.call(choices.children, function(x){ x.disabled = true; });
            b.classList.add('correct');
            var built = addNode(n, false); flow.replaceChild(built, slot);
            banner.hidden = false; banner.className = 'banner great'; banner.textContent = '✅ ' + pick(GREAT) + ' זה שלב של ' + tbRoleLabel(st.role) + '.';
            k++;
            setTimeout(nextQuestion, 1100);
          } else {
            b.disabled = true; b.classList.add('wrong');
            banner.hidden = false; banner.className = 'banner good'; banner.textContent = 'לא בדיוק. רמז: הגמרא עושה כאן מהלך של ' + tbRoleLabel(st.role) + '. נסו שוב.';
          }
        });
        choices.appendChild(b);
      });
      try{ slot.scrollIntoView({block:'nearest'}); }catch(e){}
    }
    show('sugya-build');
    nextQuestion();
  }
  document.getElementById('btnBuildContinue').addEventListener('click', function(){
    var cb = buildDone; buildDone = null;
    if(cb) cb();
  });

  // ---- 1) "find the dispute" (sugya.dispute) ----
  function tbDisputeValid(s){
    var d = s && s.dispute;
    return !!(d && d.topic && Array.isArray(d.sides) && d.sides.length >= 2 && d.sides.every(function(x){ return x && x.who && x.says; }));
  }
  function tbChapterOfSugya(id){ return CHAPTERS.filter(function(ch){ return ch.sugyaIds.indexOf(id) !== -1; })[0] || null; }
  function tbDisputeQuestions(s){
    if(!tbDisputeValid(s)) return [];
    var d = s.dispute, qs = [], title = tbSugyaTitle(s.id);
    var wrong = (d.disputeWrong || s.disputeWrong || []).filter(function(t){ return t && t !== d.topic; });
    if(wrong.length < 3){
      var ch = tbChapterOfSugya(s.id), data = ch && chapterData.get(ch.id);
      var others = [];
      if(data) Object.keys(data.sugyas).forEach(function(id){
        var o = data.sugyas[id];
        if(id !== s.id && tbDisputeValid(o) && o.dispute.topic !== d.topic && wrong.indexOf(o.dispute.topic) === -1) others.push(o.dispute.topic);
      });
      wrong = wrong.concat(shuffleArr(others).slice(0, 3 - wrong.length));
    }
    if(wrong.length >= 2){
      qs.push({prompt:'על מה חולקים בסוגיה הזאת?', source:title, choices:[d.topic].concat(shuffleArr(wrong.slice()).slice(0, 3)), why:d.reason || ''});
    }
    var names = [];
    d.sides.forEach(function(x){ if(names.indexOf(x.who) === -1) names.push(x.who); });
    shuffleArr(d.sides.slice(0, 4)).forEach(function(x){
      var rest = names.filter(function(n){ return n !== x.who; });
      if(!rest.length) return;
      qs.push({prompt:'מי אומר את זה?', quote:x.says, source:title, choices:[x.who].concat(rest), why:x.who + ' — ' + x.says + '.'});
    });
    return qs.length >= 2 ? qs : [];
  }
  function tbRunDispute(box, s, onClose, onStars){
    var qs = tbDisputeQuestions(s);
    if(!qs.length) return false;
    tbQuizRun(box, {
      title:'⚖️ מצא את המחלוקת', sub:tbSugyaTitle(s.id), questions:qs, onClose:onClose,
      rebuild:function(){ return tbDisputeQuestions(s); },
      onFinish:function(c, t){ var st = tbMiniAward('d:' + s.id, c, t); if(onStars) onStars(); return st; }
    });
    return true;
  }

  // ---- 2) "who said it?" (sugya.whoSaid) ----
  function tbWhoItems(s){
    return ((s && s.whoSaid) || []).filter(function(x){
      return x && x.quote && x.who && Array.isArray(x.wrong) && x.wrong.length >= 2;
    });
  }
  function tbWhoQuestions(pool, n){
    return shuffleArr(pool.slice()).slice(0, n).map(function(p){
      var x = p.item;
      return {prompt:'מי אמר?', quote:'״' + x.quote + '״', source:tbSugyaTitle(p.id),
        choices:[x.who].concat(shuffleArr(x.wrong.slice()).slice(0, 3)),
        why:(x.why || '') };
    });
  }
  function tbRunWho(box, pool, n, onClose, award, onStars){
    if(!pool.length) return false;
    tbQuizRun(box, {
      title:'🗣️ מי אמר?', sub:n < pool.length ? 'שאלות אקראיות מסוגיות שכבר למדתם' : '', questions:tbWhoQuestions(pool, n), onClose:onClose,
      rebuild:function(){ return tbWhoQuestions(pool, n); },
      onFinish:function(c, t){ var st = tbMiniAward(award, c, t); if(onStars) onStars(); return st; }
    });
    return true;
  }
  function tbWhoPoolFromSugya(s){ return tbWhoItems(s).map(function(x){ return {id:s.id, item:x}; }); }
  function tbWhoPoolActiveChapter(){
    var pool = [];
    (activeChapter().units || []).forEach(function(u){
      var s = SUGYA_BY_ID[u.id];
      if(s && progress[u.id] && progress[u.id].mastered) pool = pool.concat(tbWhoPoolFromSugya(s));
    });
    return pool;
  }

  // summary screen entries for both games
  function tbMiniSetupSummary(s){
    var row = document.getElementById('summaryPracticeRow'), box = document.getElementById('summaryPracticeBox');
    var bd = document.getElementById('btnSummaryDispute'), bw = document.getElementById('btnSummaryWho'), br = document.getElementById('btnSummaryRole');
    box.__tbQGen = (box.__tbQGen || 0) + 1;
    box.hidden = true; box.innerHTML = '';
    var hasD = tbDisputeQuestions(s).length > 0, hasW = tbWhoItems(s).length > 0, hasR = tbRoleQuestions(s).length > 0;
    bd.hidden = !hasD; bw.hidden = !hasW; br.hidden = !hasR; row.hidden = !(hasD || hasW || hasR);
    bd.setAttribute('aria-expanded', 'false'); bw.setAttribute('aria-expanded', 'false'); br.setAttribute('aria-expanded', 'false');
    tbMiniSummaryLabels(s);
  }
  function tbMiniSummaryLabels(s){
    document.getElementById('btnSummaryDispute').textContent = '⚖️ מצא את המחלוקת' + tbStarsText(tbMiniStarsOf('d:' + s.id));
    document.getElementById('btnSummaryWho').textContent = '🗣️ מי אמר?' + tbStarsText(tbMiniStarsOf('w:' + s.id));
    document.getElementById('btnSummaryRole').textContent = '🎭 בתפקיד החכם' + tbStarsText(tbMiniStarsOf('r:' + s.id));
  }
  function tbMiniSummaryToggle(btn, runner){
    var s = tbSummarySugya, box = document.getElementById('summaryPracticeBox');
    if(!s) return;
    var wasOpen = !box.hidden && btn.getAttribute('aria-expanded') === 'true';
    function closeBox(){
      box.__tbQGen = (box.__tbQGen || 0) + 1;
      box.hidden = true; box.innerHTML = '';
      document.getElementById('btnSummaryDispute').setAttribute('aria-expanded', 'false');
      document.getElementById('btnSummaryWho').setAttribute('aria-expanded', 'false');
      document.getElementById('btnSummaryRole').setAttribute('aria-expanded', 'false');
    }
    closeBox();
    if(wasOpen) return;
    box.hidden = false; btn.setAttribute('aria-expanded', 'true');
    if(!runner(box, s, closeBox, function(){ tbMiniSummaryLabels(s); })){ closeBox(); return; }
    try{ box.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
  }
  document.getElementById('btnSummaryDispute').addEventListener('click', function(){
    tbMiniSummaryToggle(this, function(box, s, close, stars){ return tbRunDispute(box, s, close, stars); });
  });
  document.getElementById('btnSummaryRole').addEventListener('click', function(){
    tbMiniSummaryToggle(this, function(box, s, close, stars){ return tbRunRole(box, s, close, stars); });
  });
  document.getElementById('btnSummaryWho').addEventListener('click', function(){
    tbMiniSummaryToggle(this, function(box, s, close, stars){ return tbRunWho(box, tbWhoPoolFromSugya(s), 4, close, 'w:' + s.id, stars); });
  });

  // ---- 2b) role play: "you are the sage" — answer as the speaker (a position in a dispute, or the reply to a challenge) ----
  function tbRoleQuestions(s, who){
    var qs = [], title = tbSugyaTitle(s.id);
    var ch = tbChapterOfSugya(s.id), data = ch && chapterData.get(ch.id);
    var otherSays = [], otherAnswers = [];
    if(data) Object.keys(data.sugyas).forEach(function(id){
      var o = data.sugyas[id]; if(id === s.id) return;
      if(tbDisputeValid(o)) o.dispute.sides.forEach(function(x){ otherSays.push(x.says); });
      (o.steps || []).forEach(function(st){ if(st.role === 'terutz' && st.roleLabel) otherAnswers.push(st.roleLabel); });
    });
    function fill(correct, near, far){
      var wrong = near.filter(function(t, i, a){ return t && t !== correct && a.indexOf(t) === i; });
      if(wrong.length < 3) wrong = wrong.concat(shuffleArr(far.filter(function(t){ return t && t !== correct && wrong.indexOf(t) === -1; })).slice(0, 3 - wrong.length));
      return wrong.slice(0, 3);
    }
    if(tbDisputeValid(s)){
      var sides = s.dispute.sides.slice(0, 4);
      sides.forEach(function(x){
        if(who && x.who !== who) return;
        var near = sides.filter(function(y){ return y !== x; }).map(function(y){ return y.says; });
        var wrong = fill(x.says, near, otherSays);
        if(wrong.length >= 2) qs.push({prompt:'🎭 את/ה ' + x.who + '. מה אתה אומר בסוגיה?', source:title, choices:[x.says].concat(wrong), why:s.dispute.reason || (x.who + ' — ' + x.says + '.')});
      });
    }
    if(who && tbDisputeValid(s)){
      // character mode: face the other side and name the root of the disagreement
      var me = s.dispute.sides.filter(function(x){ return x.who === who; })[0];
      var others = s.dispute.sides.filter(function(x){ return x !== me; });
      if(me && others.length){
        var opp = others[0];
        var nearO = others.slice(1).map(function(y){ return y.says; });
        var wrongO = fill(opp.says, nearO.concat([me.says]), otherSays);
        if(wrongO.length >= 2) qs.push({prompt:'🎭 את/ה ' + who + '. מולך עומד ' + opp.who + '. מה הוא טוען?', source:title, choices:[opp.says].concat(wrongO), why:opp.who + ' — ' + opp.says + '.'});
        if(s.dispute.reason){
          var otherReasons = [];
          if(data) Object.keys(data.sugyas).forEach(function(id){ var o = data.sugyas[id]; if(id !== s.id && tbDisputeValid(o) && o.dispute.reason) otherReasons.push(o.dispute.reason); });
          var wrongR = shuffleArr(otherReasons.filter(function(t){ return t !== s.dispute.reason; })).slice(0, 3);
          if(wrongR.length >= 2) qs.push({prompt:'🎭 את/ה ' + who + '. על מה, בעצם, אתם חלוקים — מה שורש המחלוקת בינך לבין ' + opp.who + '?', source:title, choices:[s.dispute.reason].concat(wrongR), why:s.dispute.reason});
        }
      }
    }
    var steps = s.steps || [];
    for(var i = 0; i < steps.length - 1; i++){
      var a = steps[i], b = steps[i+1];
      if((a.role === 'kushya' || a.role === 'sheela') && b.role === 'terutz' && a.roleLabel && b.roleLabel){
        var near2 = steps.filter(function(st, j){ return j !== i+1 && st.role === 'terutz' && st.roleLabel; }).map(function(st){ return st.roleLabel; });
        var wrong2 = fill(b.roleLabel, near2, otherAnswers);
        if(wrong2.length >= 2) qs.push({prompt:'🎭 את/ה החכם שצריך לענות. ' + (a.role === 'kushya' ? 'מקשים עליך' : 'שואלים אותך') + ': ״' + a.roleLabel + '״ — מה עונים?', source:title, choices:[b.roleLabel].concat(wrong2), why:b.roleLabel});
      }
    }
    return qs.slice(0, 5);
  }
  function tbRunRole(box, s, onClose, onStars){
    if(!tbRoleQuestions(s).length) return false;
    if(!tbDisputeValid(s)){ tbRunRoleWith(box, s, onClose, onStars, null); return true; }
    // choose a character first, then the court "continues the debate" with that sage
    box.innerHTML = '';
    var wrap = tbOgEl('div', 'tb-og'), hd = tbOgEl('div', 'tb-og-head');
    hd.appendChild(tbOgEl('h3', 'tb-og-title', '🎭 בתפקיד החכם'));
    var close = tbOgEl('button', 'btn btn-ghost tb-og-close', '✕ סגירה');
    close.type = 'button'; close.addEventListener('click', onClose);
    hd.appendChild(close); wrap.appendChild(hd);
    wrap.appendChild(tbOgEl('div', 'tb-og-sub', 'מי תרצו להיות בבית המדרש?'));
    var row = tbOgEl('div', 'btn-row');
    s.dispute.sides.slice(0, 4).forEach(function(x){
      var b = tbOgEl('button', 'btn btn-primary', '🎭 ' + x.who);
      b.type = 'button';
      b.addEventListener('click', function(){ tbRunRoleWith(box, s, onClose, onStars, x.who); });
      row.appendChild(b);
    });
    var all = tbOgEl('button', 'btn btn-ghost', '🎲 כל התפקידים');
    all.type = 'button';
    all.addEventListener('click', function(){ tbRunRoleWith(box, s, onClose, onStars, null); });
    row.appendChild(all);
    wrap.appendChild(row); box.appendChild(wrap);
    return true;
  }
  function tbRunRoleWith(box, s, onClose, onStars, who){
    var qs = tbRoleQuestions(s, who);
    if(!qs.length) return false;
    tbQuizRun(box, {
      title:'🎭 בתפקיד החכם' + (who ? ' — ' + who : ''), sub:'עונים בשם החכם, כמו בבית המדרש', questions:qs, onClose:onClose,
      rebuild:function(){ return tbRoleQuestions(s, who); },
      onFinish:function(c, t){ var st = tbMiniAward('r:' + s.id, c, t); if(onStars) onStars(); return st; }
    });
    return true;
  }

  // ---- 2c) mistakes log: content questions the learner missed (or skipped) in the sugya steps, per profile and synced ----
  var TB_MISS_MAX = 120, TB_MISS_ROUND = 6;
  function tbMissKey(){ return pKey('gemaraMissLogV1'); }
  function tbMissLoad(){
    try{ var m = JSON.parse(localStorage.getItem(tbMissKey()) || '{}'); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }catch(e){ return {}; }
  }
  function tbMissSave(m){
    var ids = Object.keys(m);
    if(ids.length > TB_MISS_MAX){
      ids.sort(function(a, b){ return (m[a].last || '') < (m[b].last || '') ? -1 : 1; }).slice(0, ids.length - TB_MISS_MAX).forEach(function(id){ delete m[id]; });
    }
    try{ localStorage.setItem(tbMissKey(), JSON.stringify(m)); }catch(e){}
  }
  function tbMissAdd(sid, idx, question){
    if(!sid || !(idx >= 0)) return;
    var m = tbMissLoad(), id = sid + '#' + idx, cur = m[id];
    var q = (typeof question === 'string' && question.trim()) ? question.trim().slice(0, 120) : ((cur && cur.q) || '');
    m[id] = {n:Math.min(((cur && cur.n) || 0) + 1, 99), last:todayStr()};
    if(q) m[id].q = q;
    var st1 = SUGYA_BY_ID[sid] && SUGYA_BY_ID[sid].steps[idx]; if(st1) m[id].h = stepFp(st1); else if(cur && cur.h) m[id].h = cur.h;
    tbMissSave(m);
  }
  function tbMissClear(id){
    var m = tbMissLoad();
    if(m[id]){ delete m[id]; tbMissSave(m); }
  }
  function tbMissIds(){
    var m = tbMissLoad();
    if(relocateStepKeys(m)) tbMissSave(m);
    return Object.keys(m).filter(function(id){
      var p = tbRsrsParse(id);
      return p && catalogSugyas.has(p.sid) && m[id] && m[id].n > 0;
    }).sort(function(a, b){ return (m[b].n - m[a].n) || ((m[b].last || '') < (m[a].last || '') ? -1 : 1); });
  }
  function tbMissCountText(n){ return n === 1 ? 'שאלה אחת שטעיתם בה מחכה לתרגול' : n + ' שאלות שטעיתם בהן מחכות לתרגול'; }
  function tbMissRenderHome(){
    var n = tbMissIds().length;
    document.getElementById('homeMissBox').hidden = n === 0;
    document.getElementById('homeMissStatus').textContent = n ? tbMissCountText(n) + '.' : '';
  }
  async function tbMissLoadContent(){
    var need = new Set();
    tbMissIds().slice(0, TB_MISS_ROUND * 3).forEach(function(id){ var ch = tbChapterOfSugya(tbRsrsParse(id).sid); if(ch) need.add(ch.id); });
    await Promise.all(Array.from(need, function(c){ return loadChapter(c); }));
  }
  function tbMissQuestion(id){
    var p = tbRsrsParse(id), s = p && SUGYA_BY_ID[p.sid], st = s && s.steps[p.idx];
    if(!st || !st.question || !Array.isArray(st.choices) || !(st.correct >= 0) || !st.choices[st.correct]) return null;
    var right = cleanChoiceText(st.choices[st.correct]);
    var wrong = st.choices.filter(function(t, i){ return i !== st.correct; }).map(cleanChoiceText).slice(0, 3);
    if(wrong.length < 2) return null;
    return {prompt:st.question, quote:tbFirstWords(st.text, 28), source:tbSugyaTitle(p.sid), choices:[right].concat(wrong), why:st.explain || '',
      onAnswer:function(ok){ if(ok) tbMissClear(id); else tbMissAdd(p.sid, p.idx, st.question); }};
  }
  function tbMissBuild(){
    var qs = [];
    tbMissIds().forEach(function(id){ if(qs.length < TB_MISS_ROUND){ var q = tbMissQuestion(id); if(q) qs.push(q); } });
    return qs;
  }
  function tbMissStart(){
    show('missreview');
    var box = document.getElementById('missReviewBody');
    box.__tbQGen = (box.__tbQGen || 0) + 1;
    var qs = tbMissBuild();
    if(!qs.length){
      box.innerHTML = '';
      box.appendChild(tbOgEl('div', 'banner great', 'אין כרגע שאלות לתרגול. 🎉 שאלות שתטעו בהן בסוגיות יחכו לכם כאן, ותוכלו לחזור עליהן עד שתצליחו.'));
      return;
    }
    tbQuizRun(box, {
      title:'🔁 תרגול הטעויות', sub:'שאלות שטעיתם בהן בעבר. תשובה נכונה מוציאה אותן מהרשימה.', questions:qs,
      onClose:function(){ show('home'); },
      rebuild:function(){ return tbMissBuild(); },
      onFinish:function(c, t){ logActiveDay(); saveMeta(); return 0; }
    });
  }
  document.getElementById('btnHomeMiss').addEventListener('click', function(){
    withContent(this, tbMissLoadContent, tbMissStart);
  });
  document.getElementById('btnMissReviewBack').addEventListener('click', function(){
    document.getElementById('missReviewBody').__tbQGen = (document.getElementById('missReviewBody').__tbQGen || 0) + 1;
    show('home');
  });

  // ---- 3) spaced review of the sugya moves (Leitner boxes 1/3/7/14 days), stored per profile and synced ----
  var TB_RSRS_DAYS = [1, 3, 7, 14];
  var TB_RSRS_MAX = 8;
  function tbRsrsKey(){ return pKey('gemaraRoleSrsV1'); }
  function tbRsrsLoad(){
    try{ var m = JSON.parse(localStorage.getItem(tbRsrsKey()) || '{}'); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }catch(e){ return {}; }
  }
  function tbRsrsSave(m){ try{ localStorage.setItem(tbRsrsKey(), JSON.stringify(m)); }catch(e){} }
  function tbRsrsDue(box){ return dateStr(addDays(new Date(), TB_RSRS_DAYS[box - 1])); }
  // first time a step is answered (role question or solved order game): enter the schedule; later answers go through tbRsrsApply
  function tbRsrsRegister(sid, idx, correct){
    if(!sid || !(idx >= 0)) return;
    var m = tbRsrsLoad(), id = sid + '#' + idx;
    if(m[id]) return;
    var box = correct ? 2 : 1;
    m[id] = {box:box, dueDate:tbRsrsDue(box)};
    var st0 = SUGYA_BY_ID[sid] && SUGYA_BY_ID[sid].steps[idx]; if(st0) m[id].h = stepFp(st0);
    tbRsrsSave(m);
  }
  function tbRsrsApply(id, correct){
    var m = tbRsrsLoad(), cur = m[id] || {box:1};
    var box = correct ? Math.min((cur.box || 1) + 1, TB_RSRS_DAYS.length) : 1;
    m[id] = {box:box, dueDate:tbRsrsDue(box)};
    if(cur.h) m[id].h = cur.h;
    tbRsrsSave(m);
    return TB_RSRS_DAYS[box - 1];
  }
  function tbRsrsParse(id){
    var k = id.lastIndexOf('#');
    return k > 0 ? {sid:id.slice(0, k), idx:parseInt(id.slice(k + 1), 10)} : null;
  }
  function tbRsrsDueIds(){
    var m = tbRsrsLoad(), today = todayStr(), out = [];
    if(relocateStepKeys(m)) tbRsrsSave(m);
    Object.keys(m).forEach(function(id){
      var e = m[id], p = tbRsrsParse(id);
      if(!p || !e || typeof e.dueDate !== 'string' || e.dueDate > today || !catalogSugyas.has(p.sid)) return;
      var s = SUGYA_BY_ID[p.sid];
      if(s && !(s.steps[p.idx] && s.steps[p.idx].role)) return;
      out.push({id:id, due:e.dueDate});
    });
    out.sort(function(a, b){ return a.due < b.due ? -1 : (a.due > b.due ? 1 : 0); });
    return out.map(function(x){ return x.id; });
  }
  async function tbRsrsLoadContent(){
    var need = new Set();
    tbRsrsDueIds().forEach(function(id){ var ch = tbChapterOfSugya(tbRsrsParse(id).sid); if(ch) need.add(ch.id); });
    await Promise.all(Array.from(need, function(c){ return loadChapter(c); }));
  }
  function tbRsrsCountText(n){ return n === 1 ? 'מהלך אחד מחכה לחזרה' : n + ' מהלכים מחכים לחזרה'; }
  function tbRsrsRenderHome(){
    var n = tbRsrsDueIds().length;
    document.getElementById('homeRoleReviewBox').hidden = n === 0;
    document.getElementById('homeRoleReviewStatus').textContent = n ? tbRsrsCountText(n) + ' היום!' : '';
  }
  var tbRvState = null, tbRvReturn = 'home';
  function tbRvSnippet(step){
    var disp = displayText(step.text), sp = tbFindSpan(disp, step.roleCue);
    var re = /\S+/g, m, words = 0, cut = 0;
    while((m = re.exec(disp))){
      words++; cut = m.index + m[0].length;
      if(words >= 32 && (!sp || cut >= sp[1])) break;
    }
    return cut >= disp.length ? disp : disp.slice(0, cut) + ' …';
  }
  function tbRvStart(returnTo){
    tbRvReturn = returnTo || 'home';
    var ids = tbRsrsDueIds().filter(function(id){ var p = tbRsrsParse(id); return SUGYA_BY_ID[p.sid] && SUGYA_BY_ID[p.sid].steps[p.idx] && SUGYA_BY_ID[p.sid].steps[p.idx].role; });
    show('rolereview');
    var body = document.getElementById('roleReviewBody');
    body.innerHTML = '';
    if(!ids.length){
      tbRvState = null;
      document.getElementById('roleReviewProgress').textContent = '';
      body.appendChild(tbOgEl('div', 'banner good', 'אין כרגע מהלכים שמחכים לחזרה. 🎉 כשתענו על שאלות ״מה הגמרא עושה בשלב הזה?״ בסוגיות, הן יחזרו אליכם כאן אחרי יום, 3 ימים, שבוע ושבועיים.'));
      return;
    }
    tbRvState = {ids:shuffleArr(ids.slice(0, TB_RSRS_MAX)), i:0, ok:0};
    tbRvRender();
  }
  function tbRvRender(){
    var st = tbRvState, body = document.getElementById('roleReviewBody');
    var id = st.ids[st.i], p = tbRsrsParse(id), s = SUGYA_BY_ID[p.sid], step = s.steps[p.idx];
    body.innerHTML = '';
    document.getElementById('roleReviewProgress').textContent = 'שאלה ' + (st.i + 1) + ' מתוך ' + st.ids.length;
    var card = tbOgEl('div', 'gemara-card');
    var txt = tbOgEl('div', 'gemara-text tb-rv-text');
    var snippet = tbRvSnippet(step);
    txt.textContent = snippet;
    card.appendChild(txt);
    card.appendChild(tbOgEl('div', 'gemara-source', tbSugyaTitle(p.sid)));
    body.appendChild(card);
    body.appendChild(tbOgEl('h3', 'tb-mini-prompt', '🧰 מה הגמרא עושה בשלב הזה?'));
    var opts = tbOptions(step.role, step.role2), answered = false;
    var grid = tbOgEl('div', 'choice-grid');
    var banner = tbOgEl('div', 'banner');
    banner.hidden = true; banner.setAttribute('aria-live', 'polite');
    var row = tbOgEl('div', 'btn-row');
    var next = tbOgEl('button', 'btn btn-primary', st.i === st.ids.length - 1 ? 'לתוצאה ←' : 'הבא ←');
    next.type = 'button'; next.hidden = true;
    row.appendChild(next);
    opts.forEach(function(r){
      var b = tbOgEl('button', 'choice', tbRoleLabel(r));
      b.type = 'button';
      b.addEventListener('click', function(){
        if(answered) return;
        answered = true;
        var ok = r === step.role;
        if(ok) st.ok++;
        var days = tbRsrsApply(id, ok);
        Array.prototype.forEach.call(grid.children, function(btn, k){
          btn.disabled = true;
          if(opts[k] === step.role) btn.classList.add('correct'); else if(opts[k] === r) btn.classList.add('wrong');
        });
        tbFillMarked(txt, snippet, step.roleCue);
        banner.hidden = false;
        banner.className = 'banner ' + (ok ? 'great' : 'good');
        banner.textContent = tbRoleFeedback(step, {correct:ok}) + (ok ? ' נחזור על זה שוב בעוד ' + (days === 1 ? 'יום' : days + ' ימים') + '.' : ' נחזור על זה מחר.');
        next.hidden = false;
        try{ next.focus(); }catch(e){}
      });
      grid.appendChild(b);
    });
    body.appendChild(grid);
    body.appendChild(banner);
    body.appendChild(row);
    next.addEventListener('click', function(){
      if(st.i < st.ids.length - 1){ st.i++; tbRvRender(); return; }
      tbRvFinish();
    });
  }
  function tbRvFinish(){
    var st = tbRvState, body = document.getElementById('roleReviewBody');
    logActiveDay(); saveMeta(); renderTop();
    var ratio = st.ok / st.ids.length, good = ratio >= 0.8;
    body.innerHTML = '';
    document.getElementById('roleReviewProgress').textContent = '';
    body.appendChild(tbOgEl('div', 'banner ' + (good ? 'great' : 'good'),
      'סיימתם את החזרה: ' + st.ok + ' מתוך ' + st.ids.length + ' נכונות.' + (good ? ' כל הכבוד!' : ' מה שהתפספס יחזור אליכם מחר.')));
    tbRvState = null;
    var left = tbRsrsDueIds().length;
    if(left) body.appendChild(tbOgEl('p', 'lede', 'עוד ' + tbRsrsCountText(left) + '. אפשר להמשיך עוד סבב.'));
    var row = tbOgEl('div', 'btn-row');
    if(left){
      var more = tbOgEl('button', 'btn btn-primary', '🔁 סבב נוסף');
      more.type = 'button';
      more.addEventListener('click', function(){ tbRvStart(tbRvReturn); });
      row.appendChild(more);
    }
    body.appendChild(row);
  }
  document.getElementById('btnHomeRoleReview').addEventListener('click', function(){
    withContent(this, tbRsrsLoadContent, function(){ tbRvStart('home'); });
  });
  document.getElementById('btnToolboxReview').addEventListener('click', function(){
    withContent(this, tbRsrsLoadContent, function(){ tbRvStart('toolbox'); });
  });
  document.getElementById('btnRoleReviewBack').addEventListener('click', function(){
    tbRvState = null;
    if(tbRvReturn === 'toolbox') openToolbox('home'); else show('home');
  });

  // toolbox sections for the three features
  function tbRenderToolboxPractice(){
    var n = tbRsrsDueIds().length;
    document.getElementById('toolboxReviewStatus').textContent = n
      ? tbRsrsCountText(n) + '. אפשר לחזור על עד ' + TB_RSRS_MAX + ' בכל פעם.'
      : 'אין כרגע מהלכים שמחכים לחזרה. כל מהלך שתענו עליו בשאלת ״מה הגמרא עושה בשלב הזה?״ בסוגיה יחזור לכאן אחרי יום, 3 ימים, שבוע ושבועיים.';
    document.getElementById('btnToolboxReview').disabled = !n;
    var whoBox = document.getElementById('toolboxWhoBox'), dBox = document.getElementById('toolboxDisputeBox');
    [whoBox, dBox].forEach(function(b){ b.__tbQGen = (b.__tbQGen || 0) + 1; b.hidden = true; b.innerHTML = ''; });
    var pool = tbWhoPoolActiveChapter();
    var whoBtn = document.getElementById('btnToolboxWho');
    whoBtn.disabled = !pool.length;
    document.getElementById('toolboxWhoStatus').textContent = pool.length
      ? 'מביאים ציטוט מסוגיות שכבר למדתם בפרק הזה — ואתם מנחשים מי אמר אותו.'
      : 'עדיין אין בפרק הזה סוגיה שסיימתם שיש בה שאלות ״מי אמר?״. כשתסיימו סוגיה כזאת, השאלות שלה יופיעו כאן.';
    var list = document.getElementById('toolboxDisputeList');
    list.innerHTML = '';
    var withD = (activeChapter().units || []).map(function(u){ return u.id; }).filter(function(id){
      return SUGYA_BY_ID[id] && progress[id] && progress[id].mastered && tbDisputeQuestions(SUGYA_BY_ID[id]).length;
    });
    var dEmpty = document.getElementById('toolboxDisputeEmpty');
    dEmpty.hidden = withD.length > 0;
    withD.forEach(function(id){
      var b = tbOgEl('button', 'unit'); b.type = 'button';
      var ic = tbOgEl('div', 'icon', '⚖️');
      var meta2 = tbOgEl('div', 'meta');
      var t = tbOgEl('b', null, tbSugyaTitle(id));
      var sub = tbOgEl('span', null, 'מצא את המחלוקת' + tbStarsText(tbMiniStarsOf('d:' + id)));
      meta2.appendChild(t); meta2.appendChild(sub);
      b.appendChild(ic); b.appendChild(meta2);
      b.addEventListener('click', function(){
        function closeBox(){ dBox.__tbQGen = (dBox.__tbQGen || 0) + 1; dBox.hidden = true; dBox.innerHTML = ''; }
        dBox.hidden = false;
        if(!tbRunDispute(dBox, SUGYA_BY_ID[id], closeBox, function(){ sub.textContent = 'מצא את המחלוקת' + tbStarsText(tbMiniStarsOf('d:' + id)); })) closeBox();
        try{ dBox.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
      });
      list.appendChild(b);
    });
  }
  document.getElementById('btnToolboxWho').addEventListener('click', function(){
    var box = document.getElementById('toolboxWhoBox');
    function closeBox(){ box.__tbQGen = (box.__tbQGen || 0) + 1; box.hidden = true; box.innerHTML = ''; }
    var pool = tbWhoPoolActiveChapter();
    box.hidden = false;
    if(!tbRunWho(box, pool, 6, closeBox, 'w:' + activeChapterId, null)) closeBox();
    try{ box.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
  });

  // ---- toolbox view: the 7 moves, a short practice, and maps of mastered sugyot ----
  var tbReturnTo = 'home';
  function openToolbox(returnTo){
    tbReturnTo = returnTo || 'home';
    try{ localStorage.setItem(tbSeenKey(), '1'); }catch(e){}
    renderToolbox();
    show('toolbox');
    Promise.all([loadChapter(activeChapterId), loadChapter('hamafkid')]).then(function(){ if(currentView === 'toolbox') renderToolbox(); }).catch(function(){});
  }
  function renderToolbox(){
    var wrap = document.getElementById('toolboxMoves');
    wrap.innerHTML = '';
    TB_ORDER.forEach(function(key){
      var R = TB_ROLES[key];
      var card = document.createElement('div'); card.className = 'tb-move';
      card.style.setProperty('--tb-c', R.color);
      var h = document.createElement('h4'); h.textContent = R.icon + ' ' + R.name;
      var p = document.createElement('p'); p.textContent = R.explain;
      var chips = document.createElement('div'); chips.className = 'tb-chips';
      R.signals.forEach(function(sig){ var c = document.createElement('span'); c.className = 'tb-chip'; c.textContent = sig; chips.appendChild(c); });
      card.appendChild(h); card.appendChild(p); card.appendChild(chips);
      var ex = TB_EXAMPLES[key];
      var s = ex && SUGYA_BY_ID[ex.id];
      var st = s && s.steps[ex.step];
      if(st){
        var exEl = document.createElement('div'); exEl.className = 'tb-example';
        var line = document.createElement('div');
        tbFillMarked(line, tbSnippet(st.text, ex.upTo), ex.cue);
        var src = document.createElement('small'); src.textContent = 'דוגמה מתוך: ' + tbSugyaTitle(ex.id);
        exEl.appendChild(line); exEl.appendChild(src);
        card.appendChild(exEl);
      }
      wrap.appendChild(card);
    });
    document.getElementById('toolboxQuizBox').hidden = true;
    var list = document.getElementById('toolboxMapList');
    list.innerHTML = '';
    document.getElementById('toolboxMapBox').innerHTML = '';
    tbRenderToolboxPractice();
    // chapter-aware: only the ACTIVE chapter's mastered tagged sugyot, in the chapter's own order
    var tbCh = activeChapter();
    var mastered = (tbCh.units || []).map(function(u){ return u.id; }).filter(function(id){
      return SUGYA_BY_ID[id] && tbSugyaHasRoles(SUGYA_BY_ID[id]) && progress[id] && progress[id].mastered;
    });
    document.getElementById('toolboxMapsChapter').textContent = '🗺️ המפות של ' + chapterFull(tbCh) + ' (כדי לראות פרק אחר, החליפו פרק במסלול)';
    var tbEmptyEl = document.getElementById('toolboxMapsEmpty');
    tbEmptyEl.textContent = 'עדיין אין בפרק הזה סוגיה עם מפה שסיימתם. כשתסיימו סוגיה שיש לה מפה, היא תופיע כאן.';
    tbEmptyEl.hidden = mastered.length > 0;
    mastered.forEach(function(id){
      var item = document.createElement('div'); item.className = 'tb-mapitem';
      var b = document.createElement('button'); b.className = 'unit'; b.type = 'button';
      b.setAttribute('aria-expanded', 'false');
      var ic = document.createElement('div'); ic.className = 'icon'; ic.textContent = '🗺️';
      var meta = document.createElement('div'); meta.className = 'meta';
      var t = document.createElement('b'); t.textContent = tbSugyaTitle(id);
      var sub = document.createElement('span'); sub.textContent = (tbSugyaDaf(SUGYA_BY_ID[id]) || 'בבא מציעא') + ' · לחצו לפתיחת המפה' + (tbOgIsDone(id) ? ' · 🧩 ✓' : '');
      meta.appendChild(t); meta.appendChild(sub);
      b.appendChild(ic); b.appendChild(meta);
      var body = document.createElement('div'); body.className = 'tb-mapbody'; body.hidden = true;
      b.addEventListener('click', function(){
        var wasOpen = !body.hidden;
        Array.prototype.forEach.call(list.querySelectorAll('.tb-mapitem'), function(it){
          it.querySelector('.tb-mapbody').hidden = true;
          var ub = it.querySelector('.unit'); ub.classList.remove('tb-open'); ub.setAttribute('aria-expanded', 'false');
        });
        if(wasOpen) return;
        tbRenderFlowMap(body, SUGYA_BY_ID[id]);
        tbOgAttach(body, SUGYA_BY_ID[id], b);
        body.hidden = false; b.classList.add('tb-open'); b.setAttribute('aria-expanded', 'true');
        try{ item.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
      });
      item.appendChild(b); item.appendChild(body);
      list.appendChild(item);
    });
  }
  var tbQuiz = [], tbQi = 0, tbQok = 0, tbQanswered = false, tbQdone = false;
  function tbStartQuiz(){
    tbQuiz = shuffleArr(TB_QUIZ.slice()); tbQi = 0; tbQok = 0; tbQdone = false;
    document.getElementById('toolboxQuizBox').hidden = false;
    tbRenderQuiz();
  }
  function tbRenderQuiz(){
    var q = tbQuiz[tbQi];
    tbQanswered = false;
    document.getElementById('toolboxQuizProgress').textContent = 'שאלה ' + (tbQi+1) + ' מתוך ' + tbQuiz.length;
    var card = document.getElementById('toolboxQuizCard');
    if(q.kind === 'word'){
      document.getElementById('toolboxQuizPrompt').textContent = 'איזה מהלך מסמנות המילים ״' + q.word + '״?';
      card.hidden = true;
    } else {
      document.getElementById('toolboxQuizPrompt').textContent = 'איזה מהלך הגמרא עושה בקטע הזה?';
      var st = SUGYA_BY_ID[q.id].steps[q.step];
      document.getElementById('toolboxQuizText').textContent = tbSnippet(st.text, q.upTo);
      document.getElementById('toolboxQuizSource').textContent = tbSugyaTitle(q.id);
      card.hidden = false;
    }
    var opts = tbOptions(q.role, null);
    var box = document.getElementById('toolboxQuizChoices');
    box.innerHTML = '';
    opts.forEach(function(r){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = tbRoleLabel(r);
      b.addEventListener('click', function(){ tbAnswerQuiz(q, r, box, opts); });
      box.appendChild(b);
    });
    document.getElementById('toolboxQuizBanner').hidden = true;
    var next = document.getElementById('btnToolboxQuizNext');
    next.hidden = true;
    next.textContent = (tbQi === tbQuiz.length - 1) ? 'לתוצאה ←' : 'הבא ←';
  }
  function tbAnswerQuiz(q, r, box, opts){
    if(tbQanswered) return;
    tbQanswered = true;
    var ok = (r === q.role);
    if(ok) tbQok++;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(opts[idx] === q.role) btn.classList.add('correct');
      else if(opts[idx] === r) btn.classList.add('wrong');
    });
    var banner = document.getElementById('toolboxQuizBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (ok ? 'great' : 'good');
    banner.textContent = (ok ? '✅ נכון! ' : 'כמעט — התשובה: ') + tbRoleLabel(q.role) + '. ' + TB_ROLES[q.role].explain;
    document.getElementById('btnToolboxQuizNext').hidden = false;
  }
  document.getElementById('btnToolboxQuizNext').addEventListener('click', function(){
    if(tbQdone){ tbStartQuiz(); return; }
    if(tbQi < tbQuiz.length - 1){ tbQi++; tbRenderQuiz(); return; }
    tbQdone = true;
    document.getElementById('toolboxQuizChoices').innerHTML = '';
    document.getElementById('toolboxQuizCard').hidden = true;
    document.getElementById('toolboxQuizPrompt').textContent = '';
    document.getElementById('toolboxQuizProgress').textContent = '';
    var banner = document.getElementById('toolboxQuizBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (tbQok >= tbQuiz.length - 1 ? 'great' : 'good');
    banner.textContent = 'סיימתם את התרגול: ' + tbQok + ' מתוך ' + tbQuiz.length + ' נכונות. ' + (tbQok >= tbQuiz.length - 1 ? 'יש לכם ארגז כלים מלא!' : 'עברו שוב על המהלכים למעלה ונסו סבב נוסף.');
    document.getElementById('btnToolboxQuizNext').textContent = 'עוד סבב ←';
  });
  document.getElementById('btnToolboxQuiz').addEventListener('click', tbStartQuiz);
  document.getElementById('btnToolboxBack').addEventListener('click', function(){ show(tbReturnTo); });
  document.getElementById('btnOpenToolbox').addEventListener('click', function(){ openToolbox('home'); });
  document.getElementById('btnToolboxOfferOpen').addEventListener('click', function(){
    document.getElementById('sugyaToolboxOffer').hidden = true;
    openToolbox('sugya');
  });
  document.getElementById('btnToolboxOfferLater').addEventListener('click', function(){
    try{ localStorage.setItem(tbSeenKey(), '1'); }catch(e){}
    document.getElementById('sugyaToolboxOffer').hidden = true;
  });

  // ---------- "זה קורה גם היום" — modern-world parallels for select sugyot (never forced where none fits naturally) ----------
  function chassidicLabel(conf){
    if(conf==='verified') return 'מקור מאומת';
    if(conf==='weak') return 'מקור — טעון אימות נוסף מול הטקסט הראשי';
    if(conf==='recollection') return 'מבוסס על זיכרון — לא אומת עצמאית';
    if(conf==='halachic_plus_weak') return 'בסיס הלכתי מאומת + זווית חסידית טעונת אימות';
    if(conf==='bridge') return 'מקור מאומת (כגשר — הזיקה לנושא הגמרא היא הוספת האפליקציה)';
    return null;
  }
  function chassidicHtml(d){
    var label = chassidicLabel(d.conf);
    var srcLine = d.src ? ('<br><br><i>📚 '+label+': '+d.src+'</i>') : '<br><br><i>💭 רעיון לחיים — מחשבה של האפליקציה, לא מובאת ממקור מסוים</i>';
    return '<b>'+d.c+'</b><br><br><b>בשליחות:</b> '+d.s+'<br><b>בחינוך:</b> '+d.h+'<br><b>עם חברים:</b> '+d.f+'<br><b>בגאולה:</b> '+d.g+srcLine;
  }
  function finishSugya(){
    var total = currentSugya.steps.length;
    var ratio = sugyaCorrectCount/total;
    var stars = ratio >= 0.9 ? 3 : (ratio >= 0.6 ? 2 : 1);
    dbSaveItem(currentSugya.id, {mastered:true, stars:stars, bestScore: ratio});
    var data = chapterData.get(activeChapterId);
    var summary = data.summary[currentSugya.id] || DEFAULT_SUGYA_SUMMARY;
    document.getElementById('summaryTitle').textContent = summary.title;
    var curChapter = CHAPTERS.find(function(ch){ return ch.id === activeChapterId; }) || {title:''};
    document.getElementById('summaryText').textContent = summary.text.replace('{correct}',sugyaCorrectCount).replace('{total}',total).replace('{chapter}',chapterFull(curChapter).replace(/^פרק /,''));
    var halEl = document.getElementById('summaryHalacha');
    var hal = halachaVisible(currentSugya) ? currentSugya.halacha : null;
    if(halEl){
      if(hal && hal.text){ halEl.hidden = false; halEl.textContent = '📌 למעשה: ' + hal.text + (hal.source ? ' (' + hal.source + ')' : '') + ' — בשאלות הלכה למעשה שואלים רב.'; }
      else halEl.hidden = true;
    }
    var modern = data.modern[currentSugya.id];
    var modernEl = document.getElementById('summaryModern');
    if(modern){ modernEl.hidden = false; modernEl.innerHTML = '<b>🌍 זה קורה גם היום:</b> ' + modern; }
    else { modernEl.hidden = true; }
    var insight = data.chassidic[currentSugya.id];
    var chassidic = insight && chassidicHtml(insight);
    var chassidicBtnRow = document.getElementById('btnToggleChassidicRow');
    var chassidicEl = document.getElementById('summaryChassidic');
    document.getElementById('btnToggleChassidic').textContent = (insight && insight.src) ? '📚 זווית חסידית' : '💭 רעיון לחיים';
    if(chassidic){ chassidicBtnRow.hidden = false; chassidicEl.innerHTML = chassidic; chassidicEl.hidden = true; }
    else { chassidicBtnRow.hidden = true; chassidicEl.hidden = true; }
    tbSetupSummaryFlow(currentSugya);
    show('summary');
  }

  // ---------- beit din (apply what was learned to new cases) ----------
  // shared identification choices for the 4 "which kind of shomer is this?"
  // cases below — same 4 options every time (with a one-line reasoning cue
  // on each) so it stays an inference exercise, not label memorization.
  var courtShown = [], courtIdx = 0, courtCorrectCount = 0, courtAnswered = false, currentCourt = null, currentCourtUnitId = null, courtPhase = 'main';
  // ---------- Beit Din station (⚖️ "תפסוק בעצמך") — a mandatory stop after EVERY
  // sugya in both chapters, not just the first one. Round 1: 4 random cases from
  // the chapter's shared pool. Any mistake in round 1 -> round 2: 4 DIFFERENT
  // cases (never repeating round 1's picks) drawn from the rest of the pool.
  // 2+ wrong in round 2 sends the student back to restudy the whole sugya —
  // the unit is left unmastered, so (via the existing sequential isUnlocked()
  // rule) the next sugya stays locked until they come back and pass. Every
  // wrong answer, in either round, always shows its explanation/verdict —
  // that was already true of answerCourt/answerCourtId and is unchanged here.
  var bdPool = null, bdUnitId = null, bdSugyaId = null, bdRound = 1, bdRound1PoolPicks = null;
  // picks `count` cases from `pool` (excluding anything in `exclude`), spreading
  // them across every shomer/metzia-category (c.idCorrect) represented in what's
  // left — round-robin, one from each category before taking a second of any —
  // so a round never comes out e.g. "3 shomer-chinam, 1 sho-el" by sheer luck.
  // Falls back to plain random fill once a category's cases run out.
  function pickBeitDinCases(pool, exclude, count){
    count = count || 4;
    var available = pool.filter(function(c){ return exclude.indexOf(c) === -1; });
    var byType = {};
    var typeOrder = [];
    available.forEach(function(c){
      if(!byType[c.idCorrect]){ byType[c.idCorrect] = []; typeOrder.push(c.idCorrect); }
      byType[c.idCorrect].push(c);
    });
    typeOrder.forEach(function(t){ shuffleArr(byType[t]); });
    var picks = [], idx = 0;
    while(picks.length < count && idx < available.length){
      var tookAny = false;
      for(var i=0; i<typeOrder.length && picks.length < count; i++){
        var bucket = byType[typeOrder[i]];
        if(bucket.length > idx){ picks.push(bucket[idx]); tookAny = true; }
      }
      if(!tookAny) break;
      idx++;
    }
    return shuffleArr(picks);
  }
  // Some sugyot (see SUGYA_COURT_CASES) have their own 6 dedicated cases,
  // written specifically about that sugya's own teaching — 3 for round 1, 3
  // DIFFERENT ones for round 2 — topped up with 3 cases from the chapter's
  // general pool each round (still type-balanced via pickBeitDinCases, and
  // never repeating round 1's pool picks in round 2). A sugya with no
  // dedicated cases yet falls back to the plain 4-from-the-general-pool
  // format — this is deliberate so rolling out per-sugya content gradually,
  // sugya by sugya, never regresses the sugyot not yet done.
  function startBeitDinStation(pool, unitId, sugyaId){
    bdPool = pool; bdUnitId = unitId; bdSugyaId = sugyaId; bdRound = 1;
    var own = chapterData.get(activeChapterId).cases[sugyaId];
    var cases;
    if(own){
      bdRound1PoolPicks = pickBeitDinCases(pool, [], 3);
      cases = shuffleArr(shuffleArr(own.slice(0,3).slice()).concat(bdRound1PoolPicks));
    } else {
      cases = pickBeitDinCases(pool, [], 4);
      bdRound1PoolPicks = cases;
    }
    currentCourt = {id: unitId, cases: cases};
    currentCourtUnitId = unitId;
    courtIdx = 0; courtCorrectCount = 0;
    document.getElementById('courtEyebrow').textContent = 'בית הדין שלך';
    document.getElementById('courtH2').textContent = 'אתה הדיין — איך תפסוק?';
    renderCourtCase();
    show('court');
  }
  function startBeitDinRound2(){
    var own = chapterData.get(activeChapterId).cases[bdSugyaId];
    var cases;
    if(own){
      var fromPool = pickBeitDinCases(bdPool, bdRound1PoolPicks, 3);
      cases = shuffleArr(shuffleArr(own.slice(3,6).slice()).concat(fromPool));
    } else {
      cases = pickBeitDinCases(bdPool, bdRound1PoolPicks, 4);
    }
    currentCourt = {id: bdUnitId, cases: cases};
    bdRound = 2;
    courtIdx = 0; courtCorrectCount = 0;
    document.getElementById('courtEyebrow').textContent = 'עוד מקרים';
    document.getElementById('courtH2').textContent = 'טעיתם קודם — תפסקו נכון בכולם מלבד טעות אחת לכל היותר כדי להמשיך';
    renderCourtCase();
  }
  function renderCourtCase(){
    var c = currentCourt.cases[courtIdx];
    courtPhase = c.idQuestion ? 'id' : 'main';
    var dots = document.getElementById('courtDots');
    dots.innerHTML = '';
    currentCourt.cases.forEach(function(_,i){
      var s = document.createElement('span');
      if(i < courtIdx) s.className='done'; else if(i===courtIdx) s.className='active';
      dots.appendChild(s);
    });
    document.getElementById('courtStory').textContent = c.story;
    renderCourtPhase();
  }
  // one case can have an optional "identify the shomer type" round before its
  // usual ruling question — courtPhase picks which one is on screen; both
  // share the same story/question/choices/banner/next DOM, no new markup.
  function renderCourtPhase(){
    var c = currentCourt.cases[courtIdx];
    courtAnswered = false;
    document.getElementById('courtBanner').hidden = true;
    document.getElementById('btnCourtNext').hidden = true;
    var box = document.getElementById('courtChoices');
    box.innerHTML = '';
    if(courtPhase === 'id'){
      document.getElementById('courtQuestion').textContent = c.idQuestion;
      courtShown = buildShownChoices(c.idChoices, c.idCorrect);
      courtShown.forEach(function(ch, i){
        var b = document.createElement('button');
        b.className = 'choice'; b.textContent = ch.text;
        b.addEventListener('click', function(){ answerCourtId(i, box); });
        box.appendChild(b);
      });
    } else {
      document.getElementById('courtQuestion').textContent = c.question;
      courtShown = getShownChoices(c);
      courtShown.forEach(function(ch, i){
        var b = document.createElement('button');
        b.className = 'choice'; b.textContent = ch.text;
        b.addEventListener('click', function(){ answerCourt(i, box); });
        box.appendChild(b);
      });
    }
  }
  function answerCourtId(i, box){
    if(courtAnswered) return;
    courtAnswered = true;
    var c = currentCourt.cases[courtIdx];
    var correct = !!courtShown[i].isCorrect;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(courtShown[idx].isCorrect) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    var banner = document.getElementById('courtBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (correct ? 'great' : 'good');
    banner.textContent = (correct ? ('⚖️ ' + pick(GREAT) + ' ') : '') + c.idExplain;
    var next = document.getElementById('btnCourtNext');
    next.textContent = 'לשאלת הדין ←';
    next.hidden = false;
  }
  function answerCourt(i, box){
    if(courtAnswered) return;
    courtAnswered = true;
    var c = currentCourt.cases[courtIdx];
    var correct = !!courtShown[i].isCorrect;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(courtShown[idx].isCorrect) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    if(correct) courtCorrectCount++;
    var banner = document.getElementById('courtBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (correct ? 'great' : 'good');
    banner.textContent = (correct ? ('⚖️ ' + pick(GREAT) + ' ') : '') + (c.verdict || '');
    if(!banner.textContent.trim()) banner.hidden = true;
    var next = document.getElementById('btnCourtNext');
    next.textContent = 'המקרה הבא ←';
    next.hidden = false;
  }
  document.getElementById('btnCourtNext').addEventListener('click', function(){
    if(courtPhase === 'id'){ courtPhase = 'main'; renderCourtPhase(); return; }
    courtIdx++;
    if(courtIdx >= currentCourt.cases.length){ finishCourt(); return; }
    renderCourtCase();
  });
  document.getElementById('btnCourtExit').addEventListener('click', function(){ show('map'); });
  function finishCourt(){
    var wrong = currentCourt.cases.length - courtCorrectCount;
    if(bdRound === 1){
      if(wrong === 0){ finishBeitDinPass(); } else { startBeitDinRound2(); }
    } else {
      if(wrong >= 2){ finishBeitDinFail(); } else { finishBeitDinPass(); }
    }
  }
  function finishBeitDinPass(){
    var stars = bdRound === 1 ? 3 : 2;
    dbSaveItem(bdUnitId, {mastered:true, stars:stars, bestScore: bdRound === 1 ? 1 : 0.75});
    document.getElementById('summaryTitle').textContent = 'עברתם את בית הדין!';
    document.getElementById('summaryText').textContent = bdRound === 1
      ? 'פסקתם נכון בכל 4 המקרים — מעולה! יישמתם לבד את מה שלמדתם על מקרים חדשים. ככה באמת לומדים גמרא!'
      : 'אחרי סבב שני, פסקתם נכון מספיק כדי להמשיך. אפשר לעבור לסוגיה הבאה.';
    show('summary');
  }
  function finishBeitDinFail(){
    var sugyaId = bdSugyaId;
    showBeitDinFailMessage(function(){
      startSugya(SUGYA_BY_ID[sugyaId]);
      show('sugya');
    });
  }
  // mandatory confirmation (no backdrop-dismiss) — the student must press the
  // button to acknowledge before being sent back to restudy the sugya.
  function showBeitDinFailMessage(onContinue){
    var overlay = document.createElement('div');
    overlay.className = 'admin-skip-overlay';
    overlay.innerHTML =
      '<div class="admin-skip-box">'+
        '<h3>צריך לחזור וללמוד שוב</h3>'+
        '<p>פסקתם נכון רק ב-'+courtCorrectCount+' מתוך '+currentCourt.cases.length+' מקרים בסבב השני. בואו נלמד את הסוגיה הזאת שוב מההתחלה, ואז ננסה את בית הדין שוב.</p>'+
        '<div class="btn-row">'+
          '<button class="btn btn-primary" id="bdFailContinueBtn">ללמוד שוב ←</button>'+
        '</div>'+
      '</div>';
    document.body.appendChild(overlay);
    overlay.querySelector('#bdFailContinueBtn').addEventListener('click', function(){
      if(overlay.parentNode) overlay.parentNode.removeChild(overlay);
      onContinue();
    });
  }

  // ---------- station (free-choice gate: match game + memory game, both required) ----------
  var stationWords = [], stationMatchDone = false, stationMemoryDone = false, stationOnContinue = null;
  // ---------- admin skip (bypass a game stage without solving it) ----------
  var ADMIN_SKIP_CODE = '7707';
  function requestAdminSkip(onApproved, opts){
    opts = opts || {};
    if(adminOpenAll() && !opts.force){ onApproved(); return; } // admin mode already approved with the code: no repeated prompts
    var overlay = document.createElement('div');
    overlay.className = 'admin-skip-overlay';
    overlay.innerHTML =
      '<div class="admin-skip-box">'+
        '<h3>'+(opts.title || 'דילוג למנהל')+'</h3>'+
        '<p>'+(opts.text || 'הזינו את קוד המנהל כדי לדלג לשלב הבא בלי לפתור אותו.')+'</p>'+
        '<input type="tel" inputmode="numeric" maxlength="4" id="adminSkipInput" placeholder="קוד">'+
        '<div class="admin-skip-err" id="adminSkipErr"></div>'+
        '<div class="btn-row">'+
          '<button class="btn btn-primary" id="adminSkipOk">אישור</button>'+
          '<button class="btn btn-ghost" id="adminSkipCancel">ביטול</button>'+
        '</div>'+
      '</div>';
    document.body.appendChild(overlay);
    var input = overlay.querySelector('#adminSkipInput');
    var err = overlay.querySelector('#adminSkipErr');
    function close(){ if(overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    function cancel(){ close(); if(opts.onCancel) opts.onCancel(); }
    overlay.querySelector('#adminSkipCancel').addEventListener('click', cancel);
    overlay.addEventListener('click', function(e){ if(e.target === overlay) cancel(); });
    function submit(){
      if(input.value === ADMIN_SKIP_CODE){
        close();
        onApproved();
      } else {
        err.textContent = 'קוד שגוי — הדילוג לא אושר.';
        input.value = '';
        input.focus();
      }
    }
    overlay.querySelector('#adminSkipOk').addEventListener('click', submit);
    input.addEventListener('keydown', function(e){ if(e.key === 'Enter') submit(); });
    setTimeout(function(){ input.focus(); }, 0);
  }

  // sugya skip: nudge the student to keep trying first, admin code required either way
  function requestSugyaSkip(nudgeMessage, onApproved){
    if(adminOpenAll()){ onApproved(); return; }
    var overlay = document.createElement('div');
    overlay.className = 'admin-skip-overlay';
    overlay.innerHTML =
      '<div class="admin-skip-box">'+
        '<h3>רגע לפני שמדלגים...</h3>'+
        '<p>'+nudgeMessage+' דילוג אפשרי רק עם קוד מנהל.</p>'+
        '<div class="btn-row">'+
          '<button class="btn btn-primary" id="sugyaSkipRetry">בוא ננסה עוד פעם ←</button>'+
        '</div>'+
        '<div class="btn-row">'+
          '<button class="btn btn-ghost admin-skip-btn" id="sugyaSkipAdmin">יש לי קוד מנהל</button>'+
        '</div>'+
      '</div>';
    document.body.appendChild(overlay);
    function close(){ if(overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    overlay.querySelector('#sugyaSkipRetry').addEventListener('click', close);
    overlay.addEventListener('click', function(e){ if(e.target === overlay) close(); });
    overlay.querySelector('#sugyaSkipAdmin').addEventListener('click', function(){
      close();
      requestAdminSkip(onApproved);
    });
  }

  // generic yes/no confirmation overlay, used for the paid "skip" options (costs coins)
  function confirmCoinAction(title, message, confirmLabel, onConfirm){
    var overlay = document.createElement('div');
    overlay.className = 'admin-skip-overlay';
    overlay.innerHTML =
      '<div class="admin-skip-box">'+
        '<h3>'+title+'</h3>'+
        '<p>'+message+'</p>'+
        '<div class="btn-row">'+
          '<button class="btn btn-primary" id="coinConfirmYes">'+confirmLabel+'</button>'+
          '<button class="btn btn-ghost" id="coinConfirmNo">ביטול</button>'+
        '</div>'+
      '</div>';
    document.body.appendChild(overlay);
    function close(){ if(overlay.parentNode) overlay.parentNode.removeChild(overlay); }
    overlay.querySelector('#coinConfirmNo').addEventListener('click', close);
    overlay.addEventListener('click', function(e){ if(e.target === overlay) close(); });
    overlay.querySelector('#coinConfirmYes').addEventListener('click', function(){ close(); onConfirm(); });
  }

  var stationBookmarkId = null;
  function openStation(words, onContinue, bookmark){
    var shortWords = (words||[]).filter(function(w){ return (w.term||'').split(/\s+/).length <= 5; });
    stationWords = shortWords.length >= 4 ? shortWords : words;
    stationBookmarkId = bookmark?.id || null;
    stationMatchDone = !!bookmark?.match;
    stationMemoryDone = !!bookmark?.memory;
    stationOnContinue = onContinue;
    renderStation();
    show('station');
  }
  function renderStation(){
    if(stationBookmarkId){
      saveStudyBookmark(stationBookmarkId,{stage:'station',match:stationMatchDone,memory:stationMemoryDone});
    }
    document.getElementById('btnStationMatch').querySelector('b').textContent = (stationMatchDone ? '✅ ' : '') + 'לימוד מילים (התאמה)';
    document.getElementById('btnStationMemory').querySelector('b').textContent = (stationMemoryDone ? '✅ ' : '') + 'משחק זיכרון';
    document.getElementById('btnStationContinue').hidden = !(stationMatchDone && stationMemoryDone);
  }
  document.getElementById('btnStationMatch').addEventListener('click', function(){
    show('match');
    startMatchGame(stationWords, function(){ stationMatchDone = true; renderStation(); show('station'); });
  });
  document.getElementById('btnStationMemory').addEventListener('click', function(){
    show('memory');
    startMemoryGame(stationWords, function(){ stationMemoryDone = true; renderStation(); show('station'); });
  });
  document.getElementById('btnStationContinue').addEventListener('click', function(){
    var cb = stationOnContinue; stationOnContinue = null;
    if(cb) cb();
  });
  document.getElementById('btnStationExit').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnStationAdminSkip').addEventListener('click', function(){
    requestAdminSkip(function(){
      stationMatchDone = true; stationMemoryDone = true;
      var cb = stationOnContinue; stationOnContinue = null;
      if(cb) cb();
    });
  });

  // ---------- admin navigation bar: once admin mode is on, free movement between steps and units (no code prompts) ----------
  var ADMIN_NAV_VIEWS = ['lesson','sugya','station','match','memory','memoryreview','memoryquiz','rashi-primer','rashi','wordrecap','quickcheck','reflect','sugya-tools','sugya-flow','court','prerefresh','sugya-intro','sugya-insight','sugya-build'];
  function refreshAdminNav(){
    var bar = document.getElementById('adminNav');
    var on = adminOpenAll() && ADMIN_NAV_VIEWS.indexOf(currentView) !== -1;
    bar.hidden = !on;
    document.body.classList.toggle('has-admin-nav', on);
    ['adminPrevStep','adminNextStep'].forEach(function(id){ document.getElementById(id).hidden = currentView !== 'sugya'; });
  }
  function adminGoUnit(delta){
    var units = activeUnits();
    var cur = readLastUnits()[activeChapterId];
    var idx = units.findIndex(function(u){ return u.id === cur; });
    if(idx < 0) idx = 0;
    var j = idx + delta;
    while(j >= 0 && j < units.length && units[j].locked) j += delta;
    if(j < 0 || j >= units.length){ show('map'); return; }
    var target = units[j].id;
    clearStudyBookmark();
    openUnit(target);
  }
  document.getElementById('adminNextUnit').addEventListener('click', function(){ adminGoUnit(1); });
  document.getElementById('adminPrevUnit').addEventListener('click', function(){ adminGoUnit(-1); });
  document.getElementById('adminNextStep').addEventListener('click', function(){ if(currentView === 'sugya' && currentSugya) goNextSugyaStep(); });
  document.getElementById('adminPrevStep').addEventListener('click', function(){
    if(currentView === 'sugya' && currentSugya && sugyaIdx > 0){ sugyaIdx--; tbWhereOpen = false; renderSugyaStep(); saveSugyaBookmark('sugya'); }
  });
  // ---------- Rashi alef-bet primer ----------
  var rashiPrimerReturnTo = 'map';
  function renderRashiAlefGrid(){
    var grid = document.getElementById('rashiAlefGrid');
    grid.innerHTML = '';
    RASHI_ALEF_BET.forEach(function(l){
      var cell = document.createElement('div');
      cell.className = 'rashi-alef-cell';
      cell.innerHTML = '<span class="print">'+l.letter+'</span><span class="rashi">'+l.letter+'</span><span class="name">'+l.name+'</span>';
      grid.appendChild(cell);
    });
  }
  function openRashiPrimer(returnTo){
    rashiPrimerReturnTo = returnTo || 'map';
    renderRashiAlefGrid();
    show('rashi-primer');
  }
  document.getElementById('btnRashiPrimerContinue').addEventListener('click', function(){
    try{ localStorage.setItem(pKey('gemaraRashiPrimerSeen'), '1'); }catch(e){}
    show(rashiPrimerReturnTo);
  });
  document.getElementById('btnRashiPrimerExit').addEventListener('click', function(){ show(rashiPrimerReturnTo); });

  // ---------- Rashi corner (per-sugya: read, transliterate, understand) ----------
  var rashiShown = [], currentRashi = null, rashiOnComplete = null, rashiChecked = false, rashiComprehensionAnswered = false;
  function startRashiCorner(sugyaData, onComplete){
    var rashi = sugyaData.rashi;
    if(!rashi){ if(onComplete) onComplete(); return; }
    currentRashi = rashi;
    rashiOnComplete = onComplete;
    rashiChecked = false;
    rashiComprehensionAnswered = false;
    document.getElementById('rashiIntro').textContent = rashi.intro;
    document.getElementById('rashiText').textContent = rashi.text;
    document.getElementById('rashiInput').value = '';
    document.getElementById('rashiBanner').hidden = true;
    document.getElementById('rashiComprehension').hidden = true;
    document.getElementById('rashiExplain').hidden = true;
    document.getElementById('btnRashiNext').hidden = true;
    document.getElementById('btnRashiCheck').disabled = false;
    var seenPrimer = false;
    try{ seenPrimer = localStorage.getItem(pKey('gemaraRashiPrimerSeen')) === '1'; }catch(e){}
    if(!seenPrimer){ openRashiPrimer('rashi'); }
    else { show('rashi'); }
  }
  document.getElementById('btnRashiAlef').addEventListener('click', function(){ openRashiPrimer('rashi'); });
  // fair similarity test: letters only (no nikud/punctuation/quotes/spaces, final letters folded), then LCS ratio + length window
  function rashiNorm(str){
    return (str||'').toString()
      .replace(/[֑-ׇ]/g,'')
      .replace(/[^א-תa-zA-Z0-9]/g,'')
      .replace(/ך/g,'כ').replace(/ם/g,'מ').replace(/ן/g,'נ').replace(/ף/g,'פ').replace(/ץ/g,'צ');
  }
  function lcsLen(a, b){
    var m = a.length, n = b.length;
    if(!m || !n) return 0;
    var prev = new Array(n+1).fill(0), cur = new Array(n+1).fill(0);
    for(var i=1;i<=m;i++){
      for(var j=1;j<=n;j++){
        cur[j] = a.charCodeAt(i-1) === b.charCodeAt(j-1) ? prev[j-1]+1 : (prev[j] > cur[j-1] ? prev[j] : cur[j-1]);
      }
      var t = prev; prev = cur; cur = t;
    }
    return prev[n];
  }
  function rashiTextMatches(typedRaw, expectedRaw){
    var t = rashiNorm(typedRaw), e = rashiNorm(expectedRaw);
    if(!t.length) return false;
    if(!e.length) return true;
    if(t === e) return true;
    if(t.length < 0.6*e.length || t.length > 1.5*e.length) return false;
    return lcsLen(t, e) / e.length >= 0.8;
  }
  document.getElementById('btnRashiCheck').addEventListener('click', function(){
    if(rashiChecked) return;
    var typedRaw = document.getElementById('rashiInput').value;
    var correct = rashiTextMatches(typedRaw, currentRashi.text);
    rashiChecked = true;
    var banner = document.getElementById('rashiBanner');
    banner.hidden = false;
    if(correct){
      banner.className = 'banner great';
      banner.textContent = '🌟 ' + pick(GREAT) + ' קראתם נכון את כתב רש"י!';
    } else {
      banner.className = 'banner good';
      banner.textContent = 'כמעט! ככה זה נכתב באותיות רגילות: "' + currentRashi.text + '". בפעם הבאה תזהו את זה מהר יותר.';
    }
    document.getElementById('btnRashiCheck').disabled = true;
    var comp = document.getElementById('rashiComprehension');
    comp.hidden = false;
    document.getElementById('rashiQuestion').textContent = currentRashi.question;
    var box = document.getElementById('rashiChoices');
    box.innerHTML = '';
    rashiShown = getShownChoices(currentRashi);
    rashiShown.forEach(function(ch, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = ch.text;
      b.addEventListener('click', function(){ answerRashiComprehension(i, box); });
      box.appendChild(b);
    });
  });
  function answerRashiComprehension(i, box){
    if(rashiComprehensionAnswered) return;
    rashiComprehensionAnswered = true;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(rashiShown[idx].isCorrect) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    var explainEl = document.getElementById('rashiExplain');
    explainEl.hidden = false;
    explainEl.innerHTML = '<b>' + (rashiShown[i].isCorrect ? pick(GREAT) : 'התשובה הנכונה:') + ' </b>' + currentRashi.explain;
    document.getElementById('btnRashiNext').hidden = false;
  }
  document.getElementById('btnRashiNext').addEventListener('click', function(){
    var cb = rashiOnComplete; rashiOnComplete = null;
    if(cb) cb();
  });
  document.getElementById('btnRashiExit').addEventListener('click', function(){ show('map'); });

  // ---------- match game (drag each meaning-chip onto its Aramaic word's slot) ----------
  var matchWords = [], matchOnComplete = null, matchSolved = 0;
  var dragChip = null, dragPointerId = null, dragStartX = 0, dragStartY = 0, dragOrigParent = null, dragOrigNext = null;
  var dragLastClientY = 0, dragAutoScrollRAF = null;
  function startMatchGame(words, onComplete){
    if(!words || !words.length){ if(onComplete) onComplete(); return; }
    matchWords = words;
    matchOnComplete = onComplete;
    matchSolved = 0;
    renderMatchGame();
  }
  function renderMatchGame(){
    document.getElementById('matchBanner').hidden = true;
    document.getElementById('btnMatchContinue').hidden = true;
    var rowsBox = document.getElementById('matchRows'); rowsBox.innerHTML = '';
    matchWords.forEach(function(w, i){
      var row = document.createElement('div');
      row.className = 'match-row';
      var term = document.createElement('div');
      term.className = 'match-term';
      term.textContent = displayText(w.term);
      var slot = document.createElement('div');
      slot.className = 'match-slot';
      slot.dataset.pairIdx = i;
      row.appendChild(term);
      row.appendChild(slot);
      rowsBox.appendChild(row);
    });
    var poolBox = document.getElementById('matchPool'); poolBox.innerHTML = '';
    var meanings = shuffleArr(matchWords.map(function(w, i){ return {idx:i, text:w.meaning}; }));
    meanings.forEach(function(m){
      var chip = document.createElement('div');
      chip.className = 'match-chip';
      chip.textContent = m.text;
      chip.dataset.pairIdx = m.idx;
      bindChipDrag(chip);
      poolBox.appendChild(chip);
    });
  }
  // Reattaches a chip to where it started, as robustly as possible: next to its original
  // sibling if that's still valid, else back into its original parent, else into the pool as a
  // last resort. Both endDrag's invalid-drop fallback and lostpointercapture's recovery path
  // share this — neither one may ever leave the chip undetached from the DOM.
  function returnChipToOrigin(chip){
    if(dragOrigNext && dragOrigNext.parentNode === dragOrigParent){
      dragOrigParent.insertBefore(chip, dragOrigNext);
      return;
    }
    if(dragOrigParent && dragOrigParent.isConnected){
      dragOrigParent.appendChild(chip);
      return;
    }
    var pool = document.getElementById('matchPool');
    if(pool) pool.appendChild(chip);
  }
  function bindChipDrag(chip){
    // dragChip/dragOrigParent/dragOrigNext/etc. are single shared variables (one drag at a
    // time, by design), so a pointerdown on a different chip while one is still active would
    // silently overwrite them mid-drag: the first chip's eventual pointerup would then run
    // endDrag() against the SECOND chip's dragOrigParent/dragOrigNext, and insertBefore() on a
    // now-detached/moved sibling throws — leaving the first chip permanently stuck in
    // position:fixed with nothing to clean it up. Refusing to start a second drag while one is
    // already active closes that path entirely.
    chip.addEventListener('pointerdown', function(e){
      if(chip.classList.contains('locked')) return;
      if(dragChip !== null) return;
      dragChip = chip; dragPointerId = e.pointerId;
      dragLastClientY = e.clientY;
      dragOrigParent = chip.parentNode; dragOrigNext = chip.nextSibling;
      var rect = chip.getBoundingClientRect();
      dragStartX = e.clientX - rect.left; dragStartY = e.clientY - rect.top;
      chip.classList.add('dragging');
      chip.style.position = 'fixed';
      chip.style.left = rect.left + 'px'; chip.style.top = rect.top + 'px';
      chip.style.width = rect.width + 'px'; chip.style.zIndex = '200';
      document.body.appendChild(chip);
      try{ chip.setPointerCapture(e.pointerId); }catch(err){}
      e.preventDefault();
      if(dragAutoScrollRAF == null) dragAutoScrollRAF = requestAnimationFrame(autoScrollDuringDrag);
    });
    chip.addEventListener('pointermove', function(e){
      if(dragChip !== chip || e.pointerId !== dragPointerId) return;
      dragLastClientY = e.clientY;
      chip.style.left = (e.clientX - dragStartX) + 'px';
      chip.style.top = (e.clientY - dragStartY) + 'px';
    });
    function endDrag(e){
      if(dragChip !== chip || e.pointerId !== dragPointerId) return;
      dragChip = null; dragPointerId = null;
      if(dragAutoScrollRAF != null){ cancelAnimationFrame(dragAutoScrollRAF); dragAutoScrollRAF = null; }
      try{ chip.releasePointerCapture(e.pointerId); }catch(err){}
      chip.style.display = 'none';
      var target = document.elementFromPoint(e.clientX, e.clientY);
      chip.style.display = '';
      var slot = target && target.closest ? target.closest('.match-slot') : null;
      chip.classList.remove('dragging');
      chip.style.position = ''; chip.style.left = ''; chip.style.top = ''; chip.style.width = ''; chip.style.zIndex = '';
      if(slot && !slot.classList.contains('filled')){
        if(String(slot.dataset.pairIdx) === String(chip.dataset.pairIdx)){
          slot.appendChild(chip);
          slot.classList.add('filled', 'correct');
          chip.classList.add('locked');
          matchSolved++;
          if(matchSolved >= matchWords.length){
            var banner = document.getElementById('matchBanner');
            banner.hidden = false; banner.className = 'banner great';
            banner.textContent = '🌟 ' + pick(GREAT) + ' חיברתם את כל המילים!';
            document.getElementById('btnMatchContinue').hidden = false;
          }
          return;
        } else {
          slot.classList.add('wrong-flash');
          setTimeout(function(){ slot.classList.remove('wrong-flash'); }, 400);
        }
      }
      returnChipToOrigin(chip);
    }
    chip.addEventListener('pointerup', endDrag);
    chip.addEventListener('pointercancel', endDrag);
    // Defense in depth: if pointer capture is ever lost without pointerup/pointercancel firing
    // (OS/browser intervening mid-gesture — this also happens mid auto-scroll on some browsers),
    // force the same cleanup endDrag does on an invalid drop rather than leaving the chip stuck.
    // No-ops if endDrag already ran (dragChip is null by then), so a normal successful drag's own
    // lostpointercapture is harmless.
    chip.addEventListener('lostpointercapture', function(e){
      if(dragChip !== chip || e.pointerId !== dragPointerId) return;
      dragChip = null; dragPointerId = null;
      if(dragAutoScrollRAF != null){ cancelAnimationFrame(dragAutoScrollRAF); dragAutoScrollRAF = null; }
      chip.classList.remove('dragging');
      chip.style.position = ''; chip.style.left = ''; chip.style.top = ''; chip.style.width = ''; chip.style.zIndex = '';
      returnChipToOrigin(chip);
    });
  }
  // While a chip is being dragged near the top/bottom edge of the viewport, auto-scroll the
  // page so drop slots outside the initially-visible area can be reached (chips use
  // position:fixed, so they stay correctly placed under the pointer as the page scrolls under
  // them; elementFromPoint in endDrag is viewport-relative too, so no other change is needed).
  function autoScrollDuringDrag(){
    if(!dragChip){ dragAutoScrollRAF = null; return; }
    var EDGE = 70, MAX_SPEED = 16;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var y = dragLastClientY;
    var delta = 0;
    if(y < EDGE){ delta = -MAX_SPEED * ((EDGE - y) / EDGE); }
    else if(y > vh - EDGE){ delta = MAX_SPEED * ((y - (vh - EDGE)) / EDGE); }
    if(delta) window.scrollBy(0, delta);
    dragAutoScrollRAF = requestAnimationFrame(autoScrollDuringDrag);
  }
  document.getElementById('btnMatchContinue').addEventListener('click', function(){
    var cb = matchOnComplete; matchOnComplete = null;
    if(cb) cb();
  });
  document.getElementById('btnMatchExit').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnMatchAdminSkip').addEventListener('click', function(){
    requestAdminSkip(function(){
      var cb = matchOnComplete; matchOnComplete = null;
      if(cb) cb();
    });
  });

  // ---------- memory game (end-of-unit review) ----------
  // Flow: match pairs (tiles are removed + grid shrinks as each pair is found) -> vocabulary
  // review page (every pair just found, for memorizing) -> gating quiz on those same words
  // (must pass to proceed; failing lets the player retry the quiz). This whole chain is driven
  // generically by whatever wordBank/words array is passed in, so it works for any sugya in
  // either chapter with zero per-sugya code.
  var memoryWords = [], memoryCards = [], memoryFlipped = [], memoryMatchedCount = 0, memoryLock = false, memoryOnComplete = null;
  function startMemoryGame(words, onComplete){
    if(!words || !words.length){ if(onComplete) onComplete(); return; }
    memoryWords = words;
    memoryOnComplete = onComplete;
    memoryMatchedCount = 0; memoryFlipped = []; memoryLock = false;
    var cards = [];
    words.forEach(function(w, i){
      cards.push({pairId:i, label:displayText(w.term), kind:'term', revealed:false, matched:false});
      cards.push({pairId:i, label:w.meaning, kind:'meaning', revealed:false, matched:false});
    });
    shuffleArr(cards);
    memoryCards = cards.map(function(c, idx){ c.idx = idx; return c; });
    renderMemoryGrid();
  }
  function renderMemoryGrid(){
    var grid = document.getElementById('memoryGrid');
    grid.innerHTML = '';
    document.getElementById('memoryBanner').hidden = true;
    document.getElementById('btnMemoryContinue').hidden = true;
    memoryCards.forEach(function(c){
      var b = document.createElement('button');
      var faceUp = c.revealed || c.matched;
      b.className = 'memory-card' + (c.matched ? ' matched' : '') + (!faceUp ? ' hidden-face' : '');
      b.textContent = faceUp ? c.label : '🕯️';
      b.disabled = c.matched;
      b.addEventListener('click', function(){ flipMemoryCard(c.idx); });
      grid.appendChild(b);
    });
  }
  function flipMemoryCard(idx){
    if(memoryLock) return;
    var c = memoryCards[idx];
    if(c.revealed || c.matched) return;
    c.revealed = true;
    memoryFlipped.push(c);
    renderMemoryGrid();
    if(memoryFlipped.length === 2){
      memoryLock = true;
      var a = memoryFlipped[0], b = memoryFlipped[1];
      if(a.pairId === b.pairId && a.kind !== b.kind){
        a.matched = true; b.matched = true;
        memoryMatchedCount++;
        memoryFlipped = [];
        renderMemoryGrid(); // brief highlighted "found it" flash before the pair is removed
        setTimeout(function(){
          memoryCards = memoryCards.filter(function(card){ return !card.matched; });
          memoryCards.forEach(function(card, i){ card.idx = i; }); // reindex so click handlers stay correct after removal
          memoryLock = false;
          renderMemoryGrid(); // grid now has fewer tiles and reflows/shrinks naturally
          if(memoryMatchedCount >= memoryWords.length && memoryCards.length === 0){
            var banner = document.getElementById('memoryBanner');
            banner.hidden = false; banner.className = 'banner great';
            banner.textContent = '🌟 ' + pick(GREAT) + ' מצאתם את כל הזוגות!';
            document.getElementById('btnMemoryContinue').hidden = false;
          }
        }, 550);
      } else {
        setTimeout(function(){
          a.revealed = false; b.revealed = false;
          memoryFlipped = [];
          memoryLock = false;
          renderMemoryGrid();
        }, 700);
      }
    }
  }
  document.getElementById('btnMemoryContinue').addEventListener('click', function(){
    startMemoryReview();
  });
  document.getElementById('btnMemoryExit').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnMemoryAdminSkip').addEventListener('click', function(){
    requestAdminSkip(function(){
      var cb = memoryOnComplete; memoryOnComplete = null;
      if(cb) cb();
    });
  });

  // ---------- memory review (vocabulary recap shown right after the matching game) ----------
  function startMemoryReview(){
    var list = document.getElementById('memoryReviewList');
    list.innerHTML = '';
    memoryWords.forEach(function(w){
      var row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = '<b>'+displayText(w.term)+'</b><span>'+w.meaning+'</span>';
      list.appendChild(row);
    });
    show('memoryreview');
  }
  document.getElementById('btnMemoryReviewContinue').addEventListener('click', function(){ startMemoryQuiz(); });
  document.getElementById('btnMemoryReviewExit').addEventListener('click', function(){ show('map'); });

  // ---------- memory quiz (gates progress: must pass on the exact words just reviewed, retry on failure) ----------
  var MEMORY_QUIZ_PASS_RATIO = 0.8;
  var memoryQuizQuestions = [], memoryQuizIdx = 0, memoryQuizCorrect = 0, memoryQuizAnswered = false, memoryQuizNextAction = null;
  function buildMemoryQuizQuestions(words){
    var terms = new Set(words.map(function(w){ return w.term; }));
    var distractorPool = DICTIONARY.filter(function(w){ return !terms.has(w.term); });
    return shuffleArr(words.slice()).map(function(w){
      var others = words.filter(function(x){ return x !== w; });
      var distractors = sampleWords(others, Math.min(2, others.length));
      var stillNeeded = 2 - distractors.length;
      if(stillNeeded > 0) distractors = distractors.concat(sampleWords(distractorPool, stillNeeded));
      var choiceWords = shuffleArr([w].concat(distractors));
      var choiceTexts = choiceWords.map(function(c){ return c.meaning; });
      return {term:w.term, choices:choiceTexts, correct:choiceTexts.indexOf(w.meaning)};
    });
  }
  function startMemoryQuiz(){
    memoryQuizQuestions = buildMemoryQuizQuestions(memoryWords);
    memoryQuizIdx = 0; memoryQuizCorrect = 0;
    renderMemoryQuiz();
    show('memoryquiz');
  }
  function renderMemoryQuiz(){
    if(memoryQuizIdx >= memoryQuizQuestions.length){ finishMemoryQuiz(); return; }
    memoryQuizAnswered = false;
    var q = memoryQuizQuestions[memoryQuizIdx];
    document.getElementById('memoryQuizProgress').textContent = 'שאלה '+(memoryQuizIdx+1)+' מתוך '+memoryQuizQuestions.length;
    document.getElementById('memoryQuizQuestion').textContent = 'מה המשמעות של "'+displayText(q.term)+'"?';
    document.getElementById('memoryQuizBanner').hidden = true;
    document.getElementById('btnMemoryQuizNext').hidden = true;
    var box = document.getElementById('memoryQuizChoices');
    box.innerHTML = '';
    q.choices.forEach(function(choiceText, i){
      var b = document.createElement('button');
      b.className = 'choice'; b.textContent = choiceText;
      b.addEventListener('click', function(){ answerMemoryQuiz(i, q, box); });
      box.appendChild(b);
    });
    memoryQuizNextAction = function(){ memoryQuizIdx++; renderMemoryQuiz(); };
  }
  function answerMemoryQuiz(i, q, box){
    if(memoryQuizAnswered) return;
    memoryQuizAnswered = true;
    var correct = (i === q.correct);
    if(correct) memoryQuizCorrect++;
    Array.prototype.forEach.call(box.children, function(btn, idx){
      btn.disabled = true;
      if(idx === q.correct) btn.classList.add('correct');
      else if(idx === i) btn.classList.add('wrong');
    });
    var banner = document.getElementById('memoryQuizBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (correct ? 'great' : 'retry');
    banner.textContent = correct ? '✓ מדויק!' : ('לא בדיוק — התשובה: "'+q.choices[q.correct]+'"');
    document.getElementById('btnMemoryQuizNext').hidden = false;
  }
  document.getElementById('btnMemoryQuizNext').addEventListener('click', function(){
    if(memoryQuizNextAction) memoryQuizNextAction();
  });
  document.getElementById('btnMemoryQuizExit').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnMemoryQuizAdminSkip').addEventListener('click', function(){
    requestAdminSkip(function(){
      var cb = memoryOnComplete; memoryOnComplete = null;
      if(cb) cb();
    });
  });
  function finishMemoryQuiz(){
    var total = memoryQuizQuestions.length;
    var ratio = total ? (memoryQuizCorrect / total) : 1;
    var passed = ratio >= MEMORY_QUIZ_PASS_RATIO;
    document.getElementById('memoryQuizProgress').textContent = '';
    document.getElementById('memoryQuizQuestion').textContent = '';
    document.getElementById('memoryQuizChoices').innerHTML = '';
    var banner = document.getElementById('memoryQuizBanner');
    banner.hidden = false;
    var nextBtn = document.getElementById('btnMemoryQuizNext');
    nextBtn.hidden = false;
    if(passed){
      banner.className = 'banner great';
      banner.textContent = '🌟 ' + pick(GREAT) + ' עברתם את מבחן המילים (' + memoryQuizCorrect + ' מתוך ' + total + ')!';
      nextBtn.textContent = 'המשך ←';
      memoryQuizNextAction = function(){
        var cb = memoryOnComplete; memoryOnComplete = null;
        if(cb) cb();
      };
    } else {
      banner.className = 'banner retry';
      banner.textContent = 'עוד לא (' + memoryQuizCorrect + ' מתוך ' + total + ') — בואו ננסה שוב, הפעם יילך טוב יותר!';
      nextBtn.textContent = 'ננסה שוב ←';
      memoryQuizNextAction = function(){ startMemoryQuiz(); };
    }
  }

  // ---------- dictionary (cumulative reference) ----------
  var dictionaryReturnTo = 'map';
  function renderDictionary(){
    stopSpeaking();
    var sorted = learnedDictionary().sort(function(a,b){
      return stripNikud(a.term).localeCompare(stripNikud(b.term), 'he');
    });
    var q = stripNikud((document.getElementById('dictSearch').value||'').trim());
    var filtered = q ? sorted.filter(function(w){
      return stripNikud(w.term).indexOf(q) !== -1 || w.meaning.indexOf(q) !== -1;
    }) : sorted;
    var list = document.getElementById('dictList');
    list.innerHTML = '';
    document.getElementById('dictNoResults').hidden = filtered.length > 0;
    filtered.forEach(function(w){
      var row = document.createElement('div');
      row.className = 'dict-item';
      row.innerHTML = '<b>'+displayText(w.term)+'</b><span>'+w.meaning+'</span>';
      addWordAudio(row,w.term,true);
      list.appendChild(row);
    });
  }
  document.getElementById('btnDict').addEventListener('click', function(){
    withContent(this,loadReviewContent,function(){
      dictionaryReturnTo = currentView;
      document.getElementById('dictSearch').value = '';
      renderDictionary();
      setDictMode('list');
      show('dictionary');
    });
  });
  document.getElementById('dictSearch').addEventListener('input', function(){ renderDictionary(); });
  document.getElementById('btnDictBack').addEventListener('click', function(){ show(dictionaryReturnTo); });

  document.getElementById('btnBadges').addEventListener('click', function(){
    badgeReturnTo = currentView;
    renderBadgeList();
    show('badges');
  });
  var badgeReturnTo = 'map';
  document.getElementById('btnHomeBadges').addEventListener('click',function(){ document.getElementById('btnBadges').click(); });
  document.getElementById('btnBadgesBack').addEventListener('click', function(){ show(badgeReturnTo); });

  // ---------- story connectors (the big picture, every few sugyot) ----------
  function sugyaRangePfx(prefix,a,b){ var r=[]; for(var i=a;i<=b;i++) r.push(prefix+i); return r; }
  function sugyaRange(a,b){ return sugyaRangePfx('sugya',a,b); }
  var STORY_CHAPTERS = [
    {id:'story1', title:'מהשאלה הראשונה ועד שתי השבועות', range:'סוגיות א׳–ח׳ (דף ל״ג ע״ב – ל״ה ע״א)', chapter:'hamafkid', sugyas: sugyaRange(1,8),
      text:'הכול התחיל בשאלה פשוטה: למה המשנה צריכה למנות גם בהמה וגם כלים? משם יצאתם למסע שלם — גיליתם שלפעמים רק להגיד "אני משלם" כבר נחשב כאילו שילם, הכרתם את ארבעת השומרים השונים, וראיתם איך הגמרא בודקת כל מילה במשנה בדייקנות כירורגית.\n\nפגשתם גם את ה"תיקו" הראשון — שאלות שהגמרא עצמה משאירה פתוחות — ואת פסיקת רב הונא, שגם מי שהציע לשלם עדיין צריך להישבע, מתוך חשש עדין שמא חמד לעצמו.\n\nהסוגיה נסגרה בפתרון מפתיע של רב אשי: לפעמים שני הצדדים נשבעים גם יחד, ולקח אמון עמוק מפסוק במשלי.'},
    {id:'story2', title:'סיפור התכשיטים, וסוף שרשרת הביטול', range:'סוגיות ט׳–י״א (דף ל״ה ע״א)', chapter:'hamafkid', sugyas: sugyaRange(9,11),
      text:'פגשתם סיפור אמיתי: רב נחמן ורבא, בדיוק כשלמדו את הפרק הזה בעצמם, התמודדו עם תכשיטים שאבדו ואז נמצאו.\n\nמשם עברתם למחלוקת בין חכמי נהרדעא לאמימר על ביטול החרמה של חוב — וההלכה שנפסקה, מבוססת על הפסוק "ועשית הישר והטוב".\n\nבסוף גיליתם בדיוק איפה הזכות הזאת עוברת משלב לשלב — מכירה, ירושה, מתנה — ואיפה היא נעצרת לגמרי: ברגע שמישהי מתחתנת.'},
    {id:'story3', title:'דף חדש: שוכר, פרות, וסיפור הגננים', range:'סוגיות י״ב–י״ז (דף ל״ה ע״ב – ל״ו ע״א)', chapter:'hamafkid', sugyas: sugyaRange(12,17),
      text:'דף חדש נפתח עם משנה חדשה: שוכר שהשאיל פרה שמתה, והשואל משלם לשוכר ולא לבעלים.\n\nמשם צללתם לחידה מתמטית — כמה פרות באמת צריך לשלם כשפרה אחת עוברת בין כמה ידיים? — ולשלוש דעות שונות של אמוראים.\n\nפגשתם גם סיפור חמוד על רב חסדא, גננים וסבתא — שבו הגמרא עצמה מצטטת מילה במילה את המשנה שלמדתם קודם.'},
    {id:'story4', title:'מעגל שלם: ילדים, אגם, צוקים — וחזרה להתחלה', range:'סוגיות י״ח–כ״ב (דף ל״ו ע״א – ל״ז ע״א)', chapter:'hamafkid', sugyas: sugyaRange(18,22),
      text:'סוגיה על ילדים קטנים של שומר הובילה אתכם לנושא חדש לגמרי: בהמה שהתרשלו בה והיא מתה מוות טבעי באגם — אביי ורבא חלוקים אם זה מחייב.\n\nמשם המשכתם לצוקים ולשאלה מתי בדיוק זה נחשב פשיעה, עד לרגע הגדול: הגמרא חוזרת ממש למשנה הראשונה שלמדתם בתחילת הפרק!\n\nשלוש סוגיות שונות — הראשונה, השנייה והי״ג — נפגשות כולן יחד במקום אחד.'},
    {id:'story5', title:'גזלתי מאחד מכם — ולמה צריך גם כסף וגם כלים', range:'סוגיות כ״ג–ל״ב (דף ל״ז ע״א – ל״ח ע״א)', chapter:'hamafkid', sugyas: sugyaRange(23,32),
      text:'משנה חדשה הציגה מקרה מסקרן: מישהו מודה שגזל מאחד משניכם אבל לא יודע ממי — ומשלם לשניהם במלואם, רק כי הודה בעצמו.\n\nמכאן נפתח דיון ארוך ועשיר על מתי מוציאים ממון מתוך ספק, עם סתירות פנימיות שהגמרא פותרת אחת אחת, והוכחה שמגיעה ממסכת אחרת לגמרי (יבמות).\n\nבסוף הכול התחבר: גיליתם בדיוק למה המשנה הראשונה הזאת בכלל צריכה גם מקרה של כסף וגם מקרה של כלים.'},
    {id:'story6', title:'פירות שמתקלקלים — ופסיקה סופית', range:'סוגיות ל״ג–ל״ט (דף ל״ח ע״א – ל״ח ע״ב)', chapter:'hamafkid', sugyas: sugyaRange(33,39),
      text:'משנה חדשה: מה עושים עם פירות מופקדים שמתחילים להירקב?\n\nגיליתם שתי סיבות שונות לכך שאסור לשומר לגעת בהם, ראיתם איך קצב ההתקלקלות משנה את כל התמונה, ופגשתם השוואה יפה לגבאי צדקה שנזהרים מכל מראית עין.\n\nהסוגיה הארוכה הזאת נסגרה בפסיקה סופית — מתי הולכים לפי רבן שמעון בן גמליאל ומתי לפי חכמים.'},
    {id:'story7', title:'נכסי שבוי — מסע ארוך של אחריות', range:'סוגיות מ׳–נ״א (דף ל״ח ע״ב – מ׳ ע״א)', chapter:'hamafkid', sugyas: sugyaRange(40,51),
      text:'מתוך דיני הפירות צמח עיקרון גדול חדש: מי מנהל את הרכוש של מישהו שנשבה?\n\nפגשתם את רב ושמואל חלוקים, סיפור אמיתי על פיל שעובר דרך חור של מחט, והגדרות מדויקות למי בדיוק נחשב "שבוי", "נטוש" או "רטוש" — עם פסוקים אמיתיים שמסבירים את השמות עצמם.\n\nהמשכתם עם סבתא ושלוש בנותיה שיצרו ספק כפול, סיפור מרי בר איסק שחזר מארץ רחוקה, וסגרתם בוויכוח עדין בין חכמים שהודו בכנות כשטעו.'},
    {id:'story8', title:'חשבונות אמיתיים: תבואה, יין ושמן', range:'סוגיות נ״ב–נ״ו (דף מ׳ ע״א – מ׳ ע״ב)', chapter:'hamafkid', sugyas: sugyaRange(52,56),
      text:'הנושא עבר לכיוון מעשי יותר: כמה חיסרון טבעי מותר לבעל התבואה לצפות לו, ולמה אי אפשר פשוט לחסר במתמטיקה פשוטה?\n\nפגשתם מספרים אמיתיים — עשרה כורים, ארבעים ושמונה כדים לחבית — ואפילו כד שהתפוצץ ממש מרוב לחות.\n\nהסוגיות על יין ושמן הסתיימו בשאלה חדה: סוחר שלעולם לא מרוויח — האם הוא בכלל נקרא סוחר?'},
    {id:'story9', title:'החבית שנשברה — והמושג "שליחות יד"', range:'סוגיות נ״ז–ס״א (דף מ׳ ע״ב – מ״א ע״ב)', chapter:'hamafkid', sugyas: sugyaRange(57,61),
      text:'משנה חדשה סיפרה על חבית של מפקיד שנשברה, ומכאן נולד מושג מרכזי וחשוב: "שליחות יד" — שימוש לא מורשה בפיקדון.\n\nרבי יוחנן עצמו צחק שמי שיצליח להסביר את המשנה הזאת לפי תנא אחד — הוא ילווה אותו לבית המרחץ! שלוש דעות שונות ניסו ולא הצליחו.\n\nעד שהגעתם לוויכוח עמוק בין רב ולוי אם שליחות יד דורשת הפסד ממשי, ולבסוף לגישה חדשה לגמרי של רבא.'},
    {id:'story10', title:'כסף מוסתר, גנבים, ומקרים אמיתיים מהחיים', range:'סוגיות ס״ב–ס״ט (דף מ״ב ע״א – מ״ב ע״ב)', chapter:'hamafkid', sugyas: sugyaRange(62,69),
      text:'משנה חדשה על הפקדת כסף פתחה דיון מרתק: איך בדיוק צריך לשמור על כסף, ולמה סתם לצרור אותו לא מספיק.\n\nקיבלתם עצות חכמה אמיתיות על חיסכון וברכה, פגשתם מרוץ חימוש בין גנבים למחביאים עם טכניקות עתיקות.\n\nועקבתם אחרי כמה מקרים אמיתיים — בקתת ציד, כסף אצל אם, שור בלי שיניים, וטעות מנהל עם ערימות כשות — שבכל אחד מהם הגמרא מחלקת אחריות בזהירות רבה.'},
    {id:'story11', title:'שולחני, שליחות יד מעמיקה, והמסע להר צור', range:'סוגיות ע׳–ע״ח (דף מ״ג ע״א – מ״ג ע״ב)', chapter:'hamafkid', sugyas: sugyaRange(70,78),
      text:'שתי משניות חדשות הובילו אתכם למחוזות חדשים: כסף אצל שולחני, ואז שליחות יד בפיקדון עם שלוש דעות שונות על איך קובעים את המחיר.\n\nהגעתם לשאלה פתוחה שנשארה בלי פתרון עד תום הדף, ולבסוף גיליתם את הפתרון — ואת מושג "שבח גזילה", שעוסק במי מרוויח מעלייה בערך.\n\nהפרק הזה נסגר בסיפור בלתי נשכח: רבי זירא ששלח חבר במסע מיוחד להר צור, רק כדי לברר הלכה אחת.'},
    {id:'story12', title:'משנה אחרונה, ותיקו שחותם את הפרק', range:'סוגיות ע״ט–פ״א (דף מ״ג ע״ב – מ״ד ע״א)', chapter:'hamafkid', sugyas: sugyaRange(79,81),
      text:'המשנה האחרונה של הפרק שאלה שאלה עדינה: האם רק מחשבה על שימוש בפיקדון כבר מחייבת, גם בלי מעשה בפועל?\n\nבית שמאי ובית הלל התווכחו על אותם פסוקים ממש, ולמדתם הבחנה דקה בין חבית שנשברה לחבית שהחמיצה.\n\nולבסוף — בדיוק כמו שמתאים לפרק עשיר כל כך — השאלה האחרונה (ארנק מול יין) נשארה ב"תיקו" אמיתי, והפרק כולו נחתם במילים "הדרן עלך המפקיד"!'},
    {id:'story_sho1', title:'ארבעה שומרים מהתורה, גרזן שבור, וטריק של ״תשקה לי מים״', range:'דף צ״ד ע״ב – צ״ט ע״א', chapter:'hashoel', sugyas: [1,13,14,15,16,17,2,3,4,5,6].map(function(n){return 'sho_sugya'+n;}),
      text:'הפרק הזה פותח במקום שהפרק הקודם עצר: ארבעת סוגי השומרים שלמדתם. עכשיו גיליתם מניין בדיוק התורה לימדה אותם — משלוש פרשות סמוכות בספר שמות! ולמדתם למה דווקא השואל נחשב לאחראי ביותר מכולם: ״כל ההנאה שלו״ — הוא משתמש בחינם בלי לשלם כלום, ולכן נושא גם באחריות הגדולה ביותר.\n\nמשם עברתם לשאלה מעשית מאוד: מה קורה כששאלתם גרזן, והוא נשבר תוך כדי עבודה רגילה? פגשתם שני סיפורים אמיתיים שהגיעו לפני רבא ולפני רב, עד שרב כהנא ורב אסי קבעו פשרה הוגנת — לא גרזן חדש שלם, אבל גם לא פטור מוחלט.\n\nולמדתם טריק חכם: מי שמבקש מהמשאיל טובה קטנה, כמו ״תשקה לי מים״, ברגע ההשאלה עצמה — הופך את זה ל״שאלה בבעלים״, הפוטרת אותו מאחריות. אבל רק אם זה קורה לפני שהוא כבר שאל, לא אחרי.\n\nהגעתם למשנה חדשה על ברי ושמא (כשפרה שכורה ופרה שאולה מאותו אדם, אחת מהן מתה, ולא ברור איזו), ולמדתם שטענה ודאית מנצחת טענת ספק. וסיימתם בכלל שאחריות השואל מתחילה רק כשהחפץ מגיע ממש לידו — לא כשהוא רק בדרך.\n\nובלב המסע עצרתם סביב הכלל הגדול ״בעליו עמו״: אם הבעלים עצמם עובדים אצל השואל, הוא פטור גם אם הבהמה נשברה. עברתם מרב המנונא ועד שאלותיו החכמות של רמי בר חמא — מתי הכלל פועל ומתי לא.'},
    {id:'story_sho2', title:'מתי פרה שייכת למי, ומתי מותר לפנות שוכר', range:'דף ק׳ ע״א – ק״ג ע״א', chapter:'hashoel', sugyas: [7,8,9,10,18,19,11,12].map(function(n){return 'sho_sugya'+n;}),
      text:'המשכתם לסדרת מקרים על בעלות שנויה במחלוקת: עגל שנולד במקום ניטרלי (באגם או בפינת רחוב) בלי שברור אם זה קרה לפני או אחרי עסקת חליפין — ולמדתם שכשאין לאף צד יתרון של החזקה, הפתרון ההוגן הוא לחלק. ואותו עיקרון בדיוק חזר במקרה של זיתים שהמשיכו לגדול על עצים שנמכרו ״לעצים בלבד״ — ואפילו בעצים שנהר שטף שלמים לשדה של מישהו אחר!\n\nמשם הגעתם לסיפור חכם במיוחד: מישהו נטע עצים בשדה של חברו בלי רשות, ורב קבע לו תשלום נמוך — עד שגילה שבעל השדה בעצמו גידר ושמר על העצים בקפידה, מה שחשף את רצונו האמיתי. רב שינה את פסיקתו באותו רגע: ״גילית את דעתך האמיתית!״\n\nלמדתם גם את זמני ההודעה המדויקים לפני פינוי שוכר — תלוי בעונה ובסוג המקום — ופגשתם סיפור דרמטי על אישה חכמה שנקמה במי שהתחתן איתה כדי לגנוב ממנה מחסן, ואז מיד גירש אותה. ״כאשר עשה, כן יעשה לו״.\n\nהפרק נחתם בכלל ה״שואל בטובו לעולם״ (אפשר להמשיך לשאול חפץ שוב ושוב, כל עוד הוא במצב טוב) ובדין האחרון: מי שבית ששכר קרס, זכאי להחלפה מדויקת — לא פחות ולא יותר.\n\nובדרך למדתם גם שתי הלכות יומיומיות של שכירות: מי אחראי להתקין את המזוזה בבית שכור, ומה קורה לשכר השנתי בשנה מעוברת.'},
    {id:'story_bv1', title:'חבסא או חבטא? זיהוי מתוך ההריסות, ותקרה שנשברה', range:'סוגיות א׳–ו׳', chapter:'habayit', sugyas: sugyaRangePfx('bv_sugya',1,6),
      text:'הפרק האחרון של כל המסכת פותח בחידה פורנזית ממש: בית דו-קומתי שקרס — איך יודעים מתוך ההריסות עצמן אם זה קרה ״בחבסא״ (בלחץ, הקומה התחתונה נמעכת) או ״בחבטא״ (במכה, הקומה העליונה נופלת)? כל שיטת נפילה משאירה חתימה אחרת באבנים השבורות! ורק כשהבדיקה הפיזית כבר לא אפשרית, חוזרים לחלוקה שווה בין הצדדים.\n\nמשם עברתם לעיקרון שליווה אתכם כבר כמה פעמים: ברי עדיף על שמא — מי שמזהה את אבניו בוודאות מנצח מי שרק אומר ״איני יודע״.\n\nלמדתם כמה בדיוק צריכה רצפת עלייה להישבר כדי שהדייר יוכל לרדת ולגור למטה (מחלוקת רב ושמואל), ופגשתם שלושה ספקות עדינים שהגמרא בעצמה משאירה פתוחים — אחד מהם נשאר ״תיקו״ לנצח.\n\nהגעתם לסוגיה על תקרה שנשברה ומים מהעלייה מזיקים למי שגר מתחת — עם סימן חינני לזכור מי פסק מה (״ויוסף הורד מצרימה״) — וסיימתם בפתרון היצירתי של רבי יהודה למקרה שבו בית ועלייה קרסו יחד: בעל העלייה בונה את שניהם, וממשיך לגור בעלייה שלו עד שיוחזרו לו ההוצאות.'},
    {id:'story_bv2', title:'שליש המשקל, שבור מלכא, וסיום כל המסכת', range:'סוגיות ז׳–י״ג (הסוגיות האחרונות בכל מסכת בבא מציעא!)', chapter:'habayit', sugyas: sugyaRangePfx('bv_sugya',7,13),
      text:'הגעתם לחישוב מפתיע: רבי נתן, ששימש גם כאב בית דין, קבע שבית נשחק מהר יותר בדיוק בשיעור שליש בגלל משקל העלייה שמעליו — חישוב הנדסי-הלכתי אמיתי, לא מספר שרירותי.\n\nלמדתם כלל רחב שמאחד שלוש הלכות שונות בפרק: ״כל מקום שנתנו לו חכמים רשות, והזיק — פטור״ — מקיר ועץ נופלים (עם אזהרת 30 היום המוכרת), דרך זבל ואבני בנייה ברשות הרבים, ועד נר חנוכה שהונח כמצווה.\n\nפגשתם את ״הגיעוך״ — למה אי אפשר לכפות הפקר או מתנה על מישהו, גם אם הוא ״מגיע לו״ — ואת העיקרון החשוב של שכר פועל: חייב להינתן בדיוק כפי שהוסכם, לא בתחליף.\n\nלמדתם איך האחריות לנזק עוברת משלב לשלב בשרשרת בנייה שלמה — מהחוצב ועד האדריכל — ולבסוף הגעתם למשנה האחרונה של כל המסכת: שתי גינות בגבהים שונים, וירק שצומח ביניהן. רבי מאיר, רבי יהודה ורבי שמעון נחלקו, ורבי שמעון הציע פתרון מעשי: מה שהעליון יכול להושיט יד ולקחת — שלו. נשאלה שאלה שלא נפתרה (תיקו), ואז — הרגע המרגש: אפילו שבור מלכא, מלך פרס הגוי, התרשם מהפתרון המחוכם של רבי שמעון!\n\nובדיוק כאן, במילים ״הדרן עלך הבית והעלייה — וסליקא לה מסכת בבא מציעא״, מסתיימת כל מסכת בבא מציעא כולה. כל המסע הארוך — מ״שנים אוחזין בטלית״ ועד כאן — מגיע לסיומו!'},
    {id:'story_po1', title:'מעשה ברבי יוחנן בן מתיא, שעות עבודה, ואיסור חסימה', range:'דף פ״ג ע״א – צ׳ ע״ב', chapter:'hasocher_hapoalim', sugyas: [1,2,15,16,17,3,4,5,18,19,6,7].map(function(n){return 'po_sugya'+n;}),
      text:'הפרק נפתח בסיפור יפה: רבי יוחנן בן מתיא שלח את בנו לשכור פועלים, והבן הבטיח להם סתם ״מזונות״ — בלי לפרט. האב נבהל: הבטחה כזאת, בלי הגבלה מפורשת, גדולה אפילו מסעודת שלמה המלך, כי הפועלים הם ״בני אברהם יצחק ויעקב״! לכן צריך להסכים מראש, לפני תחילת העבודה, על גבולות ברורים.\n\nמשם עברתם לכלל שעות העבודה: ריש לקיש לימד מפסוק בתהילים ש״כניסתו משלו, יציאתו משל בעל הבית״ — הפועל יוצא לעבודה רק עם הזריחה, אבל חוזר העירה רק עם רדת החשיכה ממש. ולמדתם מתי בדיוק נוהגים לפי מנהג המדינה, ומתי דווקא לפי הכלל התורני הבסיסי.\n\nהגעתם למשנה המתירה לפועל לאכול מהיבול שהוא עובד עליו, עם שרשרת דרשות מפתיעה מ״כי תבוא בכרם רעך״ — דרך כרם, קמה, וה״צד השווה״ ביניהם — עד למקור הרחב ביותר, ״כל בעלי קומה״.\n\nוהסתיים הכול בשאלה על איסור חסימת שור בזמן דישה: האם חסימה שהושמה מראש, לפני העבודה, נחשבת כמו חסימה ממש? ובמחלוקת חדה בין רבי יוחנן לריש לקיש — האם ״עקימת פיו״ (סתם דיבור, בלי מגע) יכולה להיחשב ״מעשה״ שמענישים עליו.\n\nובאמצע פגשתם סיפורים מרגשים על תורה ועל חסד: רבי חייא שנודד בין ערים כדי שהתורה לא תשתכח, ואברהם אבינו שרץ בעצמו לכבד אורחים. וחזרתם לדין הפועל עם קל וחומר מהשור — גם האדם אוכל ממה שהוא עובד בו, אבל בלי להבהב באש ולחכות לתבשיל מיוחד.'},
    {id:'story_po2', title:'ידיים ורגליים, ארבעה שומרים, ותנאי בלתי אפשרי', range:'סוגיות ח׳–י״ד (דף צ״א ע״ב – צ״ד ע״א)', chapter:'hasocher_hapoalim', sugyas: sugyaRangePfx('po_sugya',8,14),
      text:'המשכתם למשנה שבה תנא קמא מספיק בכל עבודה (אפילו רק בכתף), בעוד רבי יוסי ברבי יהודה דורש גם ידיים וגם רגליים — כמו שור שעובד בכל ארבע רגליו. ונשארתם עם שאלה שלא נפתרה לנצח: מה הדין כשדשים באווזים ותרנגולים, שאין להם ידיים כלל? ״תיקו״.\n\nלמדתם שפועל אוכל רק מהסוג שהוא עובד איתו ממש — תאנים לא ענבים, ולהפך — אבל יכול ״להתאפק״ עד שמגיע במהלך העבודה למקום טוב יותר מאותו סוג. ופגשתם משנה מפתיעה: מותר לאכול אפילו בשווי דינר שלם, הרבה מעבר לשכר עצמו — אבל חכמים בכל זאת מייעצים לא להתנהג כ״רעבתן״, כדי לא ״לסתום את הפתח בפניו״ בעתיד.\n\nהגעתם לכלל הקציצה: אפשר לוותר מראש על זכות האכילה תמורת תוספת שכר — אבל רק על מי שיש לו ״דעת״, לא על קטינים או בהמה.\n\nואז — הרגע הגדול: המשנה המפורסמת ביותר בכל דיני השמירה, ״ארבעה שומרים הן״, שעליה מבוססים כל מקרי ״בית הדין שלך״ ששיחקתם בהם! למדתם איך בדיוק דורגים סכנות — זאב אחד איננו אונס, שני זאבים כן, ושודד מזוין תמיד אונס — וסיימתם במשנה האחרונה של הפרק: אפשר להתנות ולשנות דיני שומרים (כי הם ממוניים), אבל תנאי בלתי אפשרי לגמרי (כמו ״על מנת שתעלי לרקיע״) פשוט בטל מעצמו, והמעשה עצמו נשאר תקף.'},
    {id:'story_mek1', title:'מנהג המדינה, לשון הדיוט, והלל מציל ילדים מממזרות', range:'סוגיות א׳–ה׳ (דף ק״ג ע״ב – ק״ד ע״ב)', chapter:'hamekabel', sugyas: sugyaRangePfx('mek_sugya',1,5),
      text:'הפרק נפתח בעיקרון ה״מנהג המדינה״ בעבודת אדמה: במקום שנהגו לקצור אסור לעקור, ולהפך — ולכל צד יש אינטרס אמיתי משלו (זיבול הקרקע מול קש להאכלה). רב יוסף הוסיף רשימה מעשית מדויקת: מי אחראי לכל חלק בגדר, בכלים, בתעלות ההשקיה — לפי כלל אחד: ״עיקר הבלם — של בעל הבית, שמירה יתרה — של המעבד״.\n\nלמדתם את עיקרון ״לשון הדיוט״ של רבי מאיר — איך לומדים הלכה מתוך הניסוח הרגיל שאנשים פשוטים כותבים בחוזים שלהם, בלי שחכמים המציאו אותו. ואז פגשתם את הסיפור המפורסם ביותר בפרק: הלל הזקן, שבזכות קריאה זהירה ומדויקת של ניסוח כתובת האירוסין באלכסנדריה, הציל קהילה שלמה של ילדים ממעמד ממזרות!\n\nוסיימתם בהבחנה חשובה בין הבטחה אמיתית ומחייבת ל״אסמכתא״ — הבטחה מוגזמת שאדם נותן מתוך ביטחון שהמקרה לא יקרה כלל, ולכן אינה מחייבת הלכתית.'},
    {id:'story_mek2', title:'שומשום וחיטה, ניכוש, ומכת מדינה', range:'דף ק״ד ע״ב – ק״ט ע״א', chapter:'hamekabel', sugyas: [6,7,8,16,9,10,12,13].map(function(n){return 'mek_sugya'+n;}),
      text:'סיפור על מעבד שזרע חיטה במקום שומשום, בשתי גרסאות הפוכות: כשהרווח זהה — אין פיצוי על ״חיסכון״ בבלאי הקרקע (״תכחוש ארעא ולא יכחוש מרה״); כשהרווח גבוה יותר מהמתוכנן — חולקים את התוספת, כי גם הקרקע עצמה תרמה.\n\nלמדתם שאי אפשר לטעון ״מה איכפת לך, אני אשלם בכל מקרה״ כשמסרבים לנכש עשבים — כי ״בזרא דנפל נפל״, הנזק העתידי כבר נקבע ואי אפשר לתקן אותו רטרואקטיבית.\n\nוהגעתם למשנה המבחינה בין ״מכת מדינה״ אמיתית (אסון שפגע באזור שלם, המזכה בהנחה בתשלום) לבין ביש-מזל אישי על שדה בודדת. וסיימתם בשאלת מעבד לטווח קצר מול ארוך: מי שמקבל שדה לשבע שנים שלמות יכול לזרוע פשתן כבר בשנה הראשונה, כי הוא עצמו יישאר וייהנה מהחזרת הקרקע — לעומת מעבד לטווח קצר, שלא.\n\nולמדתם גם על מיסוי עירוני: כשהעיר בונה חומה, חופרת באר או מתחזקת תעלה — כל התושבים משתתפים בתשלום, כי כולם נהנים מהם.'},
    {id:'story_mek3', title:'תשלום בזמן, כנות מוחלטת, וכבוד האדם במשכון', range:'דף ק״י ע״ב – קט״ו ע״א', chapter:'hamekabel', sugyas: [11,17,14,18,15].map(function(n){return 'mek_sugya'+n;}),
      text:'הגעתם לאחת המצוות החברתיות החשובות ביותר בתורה: איסור השהיית שכר פועל — ועל עיכובו עוברים חמישה איסורים שונים ומבטלים מצוות עשה אחת, כדי להדגיש כמה חמור הדבר. למדתם גם עיקרון דק: ניסוח מדויק (״שבוע אחד״ מול ״שבע שנים״) קובע אם שנת השמיטה נספרת בתשלום או לא, גם כשהמספרים והסכום זהים.\n\nפגשתם משנה הקובעת שתשלום חייב לבוא תמיד מתוך השדה עצמה — לא תחליף, בין אם היבול גרוע ובין אם מצוין. ורבן שמעון בן גמליאל לימד עיקרון עמוק עוד יותר: אסור לשנות תבואה גם כשהשינוי לא מזיק לאיש, מתוך יושר מוחלט ועמידה בדיבור — ״שארית ישראל לא יעשו עוולה״.\n\nוהפרק נחתם בשורה של הגנות על כבוד האדם בדיני משכון: אסור למלווה להיכנס לבית הלווה, חובה להחזיר כרית ומחרשה לשימוש היומיומי, ואסור בכלל לקחת כלי הכנת מזון כמשכון — ״כי נפש הוא חובל״, כי זה פוגע ביכולת השרידות הבסיסית של האדם, לא רק ברכושו.\n\nולמדתם את תקנת חכמים שמגינה על הפועל: שכיר שתובע את שכרו בזמנו נשבע *הוא* ונוטל. ולבסוף — גם כשמגבים חוב, משאירים לחייב כלים ומזון בסיסיים, כי גם חייב הוא בן אדם.'},
    {id:'story_sp1', title:'שליח שטעה, ודעתם של פועלים', range:'סוגיות א׳–ו׳ (דף ע״ו ע״א – ע״ו ע״ב)', chapter:'sochrim_poalim', sugyas: sugyaRangePfx('sp_sugya',1,6),
      text:'הפרק פתח בשאלה מדויקת על ביטוי אחד במשנה — ״הטעו זה את זה״ — מי בדיוק טעה במי: השליח שדיווח, או בעל הבית ששלח אותו? משם עברתם לעקרון מרתק: ״דעתם של פועלים״ — מה שפועלים באמת מצפים לו ברגע שהם נשכרים — יכול בעצמו לקבוע את הדין, ולמדתם זאת מהוכחת מקרה מקביל.\n\nשתי סיבות נוספות התבררו לכך שפועל יכול להרגיש מקופח גם כשטכנית הכול נעשה כמוסכם, ואחת מהן נסמכת ישירות על פסוק במשלי. מכאן קפצתם לנושא שונה: בגיטין, כששליח המוליך גט מהבעל לאישה וכשליח המקבל אותו בשמה חלוקים על מה בדיוק קרה — של מי הדיווח קובע?\n\nולבסוף חזרתם לפועלים: מתי בדיוק משלמים לפועל שהלך לעבודה ולא מצא אותה — התברר שההבדל האמיתי הוא אם חזר כשהכלים עדיין בידיו (מוכן לעבוד) או ריקם, ואם הוא מהסוג שלעולם לא יושב בטל.'},
    {id:'story_sp2', title:'שמין להם, ומי נושא בסיכון המחיר', range:'סוגיות ז׳–י״ב (דף ע״ו ע״ב – ע״ז ע״ב)', chapter:'sochrim_poalim', sugyas: sugyaRangePfx('sp_sugya',7,12),
      text:'המשכתם מהחלוקה הקודמת (שמין את מה שכבר נעשה, בלי קשר לתנודות מחיר) לשיטה הפוכה לגמרי: רבי דוסא סובר ששמין דווקא לפי מה שעתיד להיעשות — כלומר הפועלים עצמם נושאים בסיכון שהמחיר יעלה.\n\nאחר כך פגשתם מקרה מעשי: ״דבר האבד״ — מתי מותר לבעל השדה לשכור מחליף יקר על חשבון הפועלים המקוריים כדי להציל יבול שעומד להתקלקל. סוגיה נוספת בררה מי אחראי כשמזג האוויר משתנה לרעה בלי אזהרה, ורבא הוסיף שלושה מצבים נוספים (גשם, נהר עולה, נהר נפסק) שבהם השאלה הזו חוזרת.\n\nלבסוף נפתחה המחלוקת המרכזית של הסוגיות הבאות: ״יד פועל על העליונה״ מול ״יד פועל על התחתונה״ — כשיש ספק כמה בדיוק עבד פועל, למי יש את היתרון בספק?'},
    {id:'story_sp3', title:'היישוב, ומשנה חדשה על חמורים', range:'סוגיות י״ג–י״ח (דף ע״ז ע״ב – ע״ח ע״ב)', chapter:'sochrim_poalim', sugyas: sugyaRangePfx('sp_sugya',13,18),
      text:'המחלוקת בין ״יד פועל על העליונה״ ל״יד פועל על התחתונה״ לא נשארה פתוחה — הגמרא יישבה אותה בשני שלבים: קודם, גילוי שרב למעשה מקבל רק את שיטת החישוב של רבי דוסא (לא את הענישה הנלווית אליה), ואחר כך יישוב נוסף לגמרי שונה, הפעם במכר שדה בין מוכר לקונה, שבו עולים מושגי ״עידית וזיבורית״ ועצה מעשית מרבן שמעון בן גמליאל.\n\nהסוגיה חתמה בתשובה הסופית לשאלה שנפתחה כמה סוגיות קודם: עד כמה בדיוק שוכר עליהן מחליפים יקרים — עד שכרם המקורי, או עד 40–50 זוז, תלוי אם יש לפועלים חבילה (כלים) בידם.\n\nאחר כך נפתחה משנה חדשה לגמרי: השוכר חמור, ומה קורה כששינו את מסלול הדרך מדעת הבעלים — הר מול בקעה הם לא אותו דבר, ושלוש תיאוריות שונות ניסו להסביר למה חלק אחד במשנה מפרט ואילו החלק השני לא, עד שזוהתה שיטת רבי מאיר דרך שרשרת הוכחות.'},
    {id:'story_sp4', title:'סכנות בדרך: חמורים, אנגריא וספינה', range:'סוגיות י״ט–כ״ד (דף ע״ח ע״ב – ע״ט ע״ב)', chapter:'sochrim_poalim', sugyas: sugyaRangePfx('sp_sugya',19,24),
      text:'המשכתם לשרשרת מקרים של חמור שנקלע לצרה בדרך: אם חלה או השתגע — השוכר פטור; אם מת או נשבר — הוא מתחייב. משם לדיון על ״אנגריא״ (גיוס כפוי של בהמה לצורך ציבורי) ומחלוקת רב ושמואל האם ההבדל הקובע הוא זמניות מול קביעות, או כיוון ההליכה.\n\nסוגיה נוספת העלתה סטנדרט מחמיר יותר לחמור שמשמש לרכיבה דווקא (לא למשא) — כולל השוואה לכלי זכוכית ומקרה של מוות באמצע הדרך. מחלוקת רב ושמואל חזרה בנושא אחר: האם מותר ״לכלות את הקרן״ — כשקנייה מותרת אך שכירות שנויה במחלוקת.\n\nהסוגיה הבאה עברה מיבשה לים: ספינה שטבעה, ומחלוקת רבי נתן ורב פפא על מתי בדיוק חולקים בין בעל הספינה לבעל המטען. הפרק הזה חתם בכללי העמסה מדויקים, כולל ההבדל בין רוכב לחַמָּר (מוביל הבהמה) ודין מיוחד לנשים ברכיבה.'},
    {id:'story_sp5', title:'אומנים, הנאה הדדית, וסיום הפרק', range:'דף פ׳ ע״א – פ״ג ע״א', chapter:'sochrim_poalim', sugyas: [31,25,26,27,28,32,29,30].map(function(n){return 'sp_sugya'+n;}),
      text:'משנה חדשה פתחה נושא שלם: ״כל האומנין שומרי שכר הן״ — בעלי מלאכה שמקבלים חפצים לתיקון נחשבים שומרי שכר לכל דבר, עם דיני משכון הנלווים למעמד הזה. מיד נשאלה השאלה המתבקשת: למה בעל מלאכה בכלל נחשב שומר שכר? שרשרת הסברים ניסתה לאתר במדויק מה יוצר את ה״הנאה״ שמגדירה את חובת השמירה החמורה יותר.\n\nסוגיה נוספת עסקה בעקרון ״הואיל ונהנה״ של אמימר — מקרה של ״גמרתיו״ (סיימתי את העבודה) מול שואל שהחזיר חפץ באיחור. לאחר מכן הגעתם לנושא ״שמירה בבעלים״ — כולל סיפור אמיתי על מעיל גנוב ומקרה של אופים שעבדו בימים נפרדים.\n\nסוגיה נוגעת ללב עסקה בשומר אבידה ובמחלוקת רבה ורב יוסף סביב ״פרוטה דרב יוסף״ — האם מי שפטור ממצוות צדקה (כי הוא עצמו נתמך ממנה) פטור גם משמירת אבידה. והפרק חתם, כמו פרקים אחרים במסכת הזאת, בעיקרון החשוב של ״לפנים משורת הדין״ — דרך מחלוקת רב ורבה בר בר חנן על מעילי הסבלים ושכרם: לפעמים הדין הטכני לא מספיק, וצריך ללכת מעבר לנדרש.\n\nולקראת הסוף פגשתם עוד שתי מעשיות מהחיים — מוכר פרה שפרט את כל מומיה מראש כדי שהמקח לא יתבטל, וסדין וחמור בנחל פקוד — ולמדתם איך בית דין פוסק כשאין דין מפורש.'},
    {id:'story_em1', title:'קב בארבע אמות, והשאלה שלא נפתרה', range:'סוגיות א׳–י׳ (דף כ״א ע״א – כ״ב ע״א)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',1,10),
      text:'פתחנו את הפרק עם שאלה שנראית קטנה אך מסתעפת לשרשרת מרתקת: כמה פירות מפוזרים צריך כדי שייחשבו מציאה? רבי יצחק קבע: קב בתוך ארבע אמות — אבל רבי ירמיה לא הרפה, ושאל שוב ושוב: מה אם חצי קב בשתי אמות? מה אם שני קב בשמונה? מה אם זה שומשום קטן, או תמרים גדולים? על אף אחת מהשאלות האלה הגמרא לא ענתה — תיקו. גיליתם שלא כל שאלה בגמרא מקבלת תשובה סופית.\\n\\nמכאן עברתם לנושא גדול יותר: יֵאוּשׁ — האם אבידה שייכת למוצא כבר מהרגע שנפלה, גם לפני שהבעלים בכלל ידע שהיא חסרה? אביי ורבא נחלקו, וכל צד הביא שורה ארוכה של הוכחות — מטבעות בכיס, עיגולי דבילה, רצועות ארגמן, תרומה שהופרשה בלי לדעת אם בעל השדה יסכים, ואפילו הסיפור החי על שלושה חכמים בפרדס שאכלו תמרים בלי לשאול רשות. בסוף הגעתם להכרעה המפורסמת ״יעל קגם״ — הלכה כאביי בחמש מחלוקות ספציפיות — אבל גם שם המסע לא נגמר: עוד נשאלו שאלות על יתומים, חורשות מוגנות, ותולעים שאוכלות תמרים נשורים.'},
    {id:'story_em2', title:'כריכות ברשות הרבים, ומר זוטרא החסיד', range:'סוגיות י״א–י״ט (דף כ״ב ע״א – כ״ד ע״א)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',11,19),
      text:'הסוגיה הבאה פתחה במחלוקת שנקטעה ממש באמצע משפט! רבה ורבא נחלקו אם חבילות תבואה (כריכות) שנמצאו ברחוב שייכות למוצא, וממש כשרבה התחיל להסביר למה — נגמר הדף. רק בתחילת הדף הבא גילינו את הסוף: משום שהן עלולות להידרס. משם עברתם למסע שלם על סוגי סימנים: מחרוזות דגים (בלי סימן, כי כולם קושרים אותו קשר), חתיכות בשר (אלא אם מישהו חותך אותן בצורה ייחודית, כמו רבה בר רב הונא שחתך משולשים כדי שיהיה לו סימן משלו), וחביות יין שהרושם עליהן מאבד משמעות ברגע שכולם משתמשים באותו רושם.\\n\\nואז פגשתם את מר זוטרא החסיד: כשנגנבה ממנו כוס כסף, הוא שם לב לתלמיד ישיבה שניגב ידיים בבגד של מישהו אחר בלי לשאול — וידע מיד שזה הגנב! הסוגיה נחתמה בשרשרת שאלות על מקום שהציבור מצוי בו: אם רוב התושבים שם יהודים, האם עדיין אפשר לוותר על החפץ? ההוכחה מבתי הכנסת ובתי המדרש פתרה את זה, אחרי כמה תירוצים וחזרות.'},
    {id:'story_em3', title:'נהר בירן, ועוף שחטף בשר', range:'סוגיות כ׳–כ״ד (דף כ״ד ע״ב – כ״ה ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',20,24),
      text:'הפרק המשיך בשורת סיפורים אמיתיים ומרתקים שבוחנים מתי בדיוק מתייאשים מאבידה. אדם מצא ארבעה זוזים בנהר בירן — רב יהודה אמר לו להכריז, כי בנהר הזה יש סכרים, והבעלים עוד עשוי לקוות שהכסף ייתפס שם. שני תלמידים שאלו בדיוק אותה שאלה (מצאו ארנק, מה הדין?) וקיבלו תשובות שונות משני רבותיהם — אחד לפנים משורת הדין, והשני מטעם הלכתי אחר לגמרי. ועוד סיפור: עוף דורס חטף בשר וזרק אותו בין דקלים — ואביי התיר, כי זה בדיוק כמו זוטו של ים.\\n\\nמכאן עברתם לדיוק המשנה: מה בדיוק הסימן של ערימות מטבעות? רבי יצחק מגדלאה קבע — דווקא כשהן בצורת מגדל. ואז הגיעה שרשרת שאלות נוספת של רבי ירמיה (אותו חכם מהסוגיה הראשונה!) על צורות הנחה שונות — כשיר, כשורה, כחצובה, כסולם. חלקן נפתרו (אם אפשר להכניס קיסם ולהרים הכול יחד — חייב הכרזה), וחלקן נשארו פתוחות, בדיוק כמו אבני בית קוליס — צורת הנחה שהוזכרה גם בפולחן אלילי קדום.'},
    {id:'story_em4', title:'גוזלות מאחורי הגדר, וחבילת העצים של רבי ישמעאל', range:'סוגיות כ״ה–ל׳ (דף כ״ה ע״ב – כ״ו ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',25,30),
      text:'משנה חדשה הביאה אתכם לעולם של ספקות: גוזלות קשורים מאחורי גדר — אסור לגעת, כי אולי מישהו הצניע אותם בכוונה ואין להם סימן אמין. כלי מכוסה באשפה — אותו דין; כלי גלוי — נוטלים ומכריזים. אבל אז פגשתם סתירה בין המשנה לברייתא, ושני תירוצים יפים (רב זביד ורב פפא) שכל אחד מסביר אותה אחרת לגמרי.\\n\\nמשם עברתם למשנה על כותל ישן (שייך תמיד למוצא, שייך לאמוריים) וכותל חדש (תלוי בכיוון הידית של הסכין או הרצועה של הארנק) — ולשאלה המפתיעה: למה בבית מושכר, מה שנמצא שייך למוצא ולא לדייר האחרון? ריש לקיש הציע תשובה, אבל רב נחמן הגיע לפתרון עמוק יותר: מי שאיבד בין שלושה אנשים כבר מתייאש, כי אם הם רצו להחזיר, כבר היו מחזירים. וכאן נחתם הפרק בסיפור הכי מרגש עד כה: רבי ישמעאל ברבי יוסי עזר לאיש להרים חבילת עצים, קנה אותה, הפקיר אותה, וקנה אותה שוב — פעמיים! — רק כדי ללמד אותו על לפנים משורת הדין. ומכאן למדתם את אחד המשפטים המפורסמים ביותר בכל התלמוד: לא חרבה ירושלים אלא על שהעמידו דיניהם על דין תורה — ולא הלכו אף פעם צעד אחד מעבר לו.'},
    {id:'story_em5', title:'חנות, שולחני, ושמלה — מהי בעצם סימן?', range:'סוגיות ל״א–ל״ט (דף כ״ו ע״ב – כ״ח ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',31,39),
      text:'משנה חדשה פתחה ארבעה מקרים של חנויות ושולחנות — ומכולם למדתם כלל יסודי: מה שנמצא ממש ביד מישהו (בין תיבת הכסף לחנווני) שייך לו, ומה שנמצא לפניו (איפה שכולם עוברים) שייך למוצא. רבי אלעזר הרחיב מאוד — אפילו מטבעות על גבי השולחן עצמו שייכות למוצא — ורבא הוכיח את זה מניסוח מסורבל ומיוחד של המשנה עצמה.\\n\\nמכאן עברתם לשאלה גדולה יותר: למה שמלה (בגד) נזכרת בנפרד בתורה, אם היא כבר כלולה בכלל שור וחמור ושה? כדי ללמד היקש כללי לכל דבר עם סימן ובעלים! ואז רבא חיפש הבדל הלכתי אמיתי (לא רק תיאורטי) בין שתי דרשות שמגיעות לאותה מסקנה — ומצא אותו בשאלה של פרוטה שהוזלה או הוקרה. הפרק הגיע לשיאו בשאלה המפורסמת: האם סימנים הם מהתורה או רק תקנת חכמים? זו שאלה עם השלכה חמורה — גט שאבד ונמצא, האם מחזירים אותו לאישה על סמך תיאור בלבד? אחרי שרשרת ארוכה של ניסיונות הוכחה, שנדחו שוב ושוב, רבא הביא הוכחה סופית מהפסוק עד דרוש אחיך אותו — וההלכה נקבעה: סימנים מהתורה.'},
    {id:'story_em6', title:'אבן הטוען, ורומאי שרעד מפחד', range:'סוגיות מ׳–מ״ד (דף כ״ח ע״ב – כ״ט ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',40,44),
      text:'למדתם איך הכרזת אבידה השתנתה לאורך הדורות — משלושת הרגלים בבית המקדש, לבתי כנסת ובתי מדרש אחרי החורבן, ועד הכרזה שקטה לשכנים בתקופות של רדיפות. בירושלים הייתה אבן ציבורית מפורסמת, אבן הטוען — מעין לוח מודעות אבדות־ומציאות פיזי וקבוע. ופגשתם סיפור מרגש: רבי אמי מצא תיבה מלאה מטבעות, ורומאי שעמד שם רעד מפחד, כי בשלטונו אבידה שייכת למלך — רבי אמי הרגיע אותו: אנחנו לא כמו הפרסים.\\n\\nהסוגיה המשיכה לשאלה: מה עושים עם בעל חיים שנמצא ועושה ואוכל? רבי טרפון ורבי עקיבא נחלקו אם מותר להשתמש בכסף שהתקבל ממכירתו, ולמדתם סולם מדויק של זמנים — שנים עשר חודש לבהמה גדולה, שלושה חודשים לעגל, שלושים יום לעוף, ואפילו תרנגולת שנחשבת כבהמה גסה כי היא מטילה ביצים בקביעות! הפרק נחתם בסיפור אמיתי: רחבה שאל אם מותר להשתמש בכספי יתומים, קיבל היתר מרב יוסף — ואז אביי תיקן אותו, ורב יוסף, בהודאה כנה, חזר בו.'},
    {id:'story_em7', title:'ספרים, כלי זהב, ועד ביאת אליהו', range:'סוגיות מ״ה–מ״ט (דף כ״ט ע״ב – ל׳ ע״א)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',45,49),
      text:'משנה חדשה פתחה עולם שלם של הלכות מותאמות־אישית לכל סוג חפץ: ספרים שקוראים בהם פעם בשלושים יום כדי שלא יתעפשו (אבל לא ללמוד בהם דבר חדש!), בגדים שמנערים לצורכה ולא לכבודו, וההבדל המפתיע ביותר: כלי כסף ונחושת מותר להשתמש בהם, אבל כלי זהב וזכוכית — אסור לגעת בהם בכלל, עד ביאת אליהו הנביא! גם ספר תורה קיבל כללים משלו — שואל לא רשאי להשאיל הלאה, ומפקיד גולל רק אחת לשנים עשר חודש.\\n\\nולבסוף, רבי יוחנן סגר את הפרק הקטן הזה בעצה הפוכה ואירונית: מי שרוצה לאבד הון מהר, שילבש פשתן רומי יקר (שמתבלה), ישתמש בכלי זכוכית (שנשברים), ולא יפקח על פועליו דווקא עם השוורים (היקרים ביותר לאבד). דרך אגב, למדתם גם עצה חיובית: לשתות מים קרים דווקא מכלי מתכת, לא כלי חרס — עצה פשוטה, אבל כזו שרבי יוחנן עצמו דקדק בה.'},
    {id:'story_em8', title:'שק כבד, עיזי אביי, וחבילת העצים', range:'סוגיות נ׳–נ״ב (דף ל׳ ע״א – ל׳ ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',50,52),
      text:'משנה חדשה קבעה שלושה פטורים מהשבת אבידה: כהן שהאבידה בבית קברות, זקן שהטיפול פוגע בכבודו, ומי שההפסד שלו גדול בהרבה מערך האבידה. אבל מיד אחר כך, רבה קבע עיקרון חד: מי שהתחיל לפעול על אבידה — אפילו בפעולה קלה כמו הנעה — כבר התחייב במלואה. אביי למד את זה על בשרו: הוא זרק חלוק קטן על עזים שעמדו בשדה, ורבה הגיב מיד: עכשיו כבר התחייבת! קום והחזר אותן!\\n\\nוהנה, שוב, הסיפור הכי מרגש בפרק עד כה: רבי ישמעאל ברבי יוסי (שכבר פגשתם) עזר לאדם עם חבילת עצים כבדה, למרות שהיה פטור לגמרי מגיל וכבוד. ומכך למדתם את הדרשה היפה על והודעת להם את הדרך — לא רק את הדין היבש, אלא גם גמילות חסדים, ביקור חולים, וקבורת המת. וכאן חוזר המשפט המפורסם ביותר של כל הפרק: לא חרבה ירושלים אלא על שדנו בה דין תורה — ולא הלכו אף פעם לפנים משורת הדין.'},
    {id:'story_em9', title:'פרה שרצה בין הכרמים: מהי אבידה אמיתית?', range:'סוגיות נ״ג–נ״ו (דף ל׳ ע״ב – ל״א ע״א)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',53,56),
      text:'משנה חדשה שאלה שאלה שנשמעת פשוטה: מה בכלל נחשב אבידה? חמור שרועה בשקט בדרך — זה לא אבידה. אבל חמור עם האוכף הפוך, או פרה שרצה בפראות בין הכרמים — זו אבידה אמיתית, וחובת ההחזרה נמשכת גם אם היא בורחת ארבע וחמש פעמים! למדתם גם את הכלל המעשי: מי שהפסיד עבודה כדי להחזיר אבידה, מקבל שכר כפועל בטל — לא את מה שהיה מרוויח בפועל.\\n\\nהגמרא בדקה בדיוק מתי רועה בדרך הופך להיות אבידה — שלושה ימים רצופים של אותה בהמה באותו מקום, וברייתא הרחיבה את העיקרון גם למים גואים שמציפים שדה. ורבא גילה כאן חידוש גדול: גם הפסד קרקע (לא רק חפץ נייד) נכלל בחובת ההשבה! הסוגיה נחתמה בפתרון עדין של סתירה פנימית במשנה: רצה תלוי בכיוון הריצה, ורועה בין הכרמים תלוי בסוג הסיכון — לגוף הבהמה, או רק לקרקע.'},
    {id:'story_em10', title:'שלח תשלח עד העבט תעביטנו: כפל הלשון מלמד', range:'סוגיות נ״ז–ס״א (דף ל״א ע״א – ל״א ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',57,61),
      text:'כאן נפתחת שרשרת דרשות יפהפייה שחוזרת על אותו דפוס שוב ושוב: בכל פעם שהתורה כותבת פועל פעמיים (כמו שלח תשלח), זה לא בזבוז מילים — זה מלמד שני דברים שונים. שילוח הקן חל גם כשהביצים דרושות למצווה אחרת. מצוות תוכחה חלה גם הפוך — תלמיד שמעיר לרבו. פריקה וטעינה חלות גם כשבעל הבהמה לא נמצא. מות יומת והכה תכה מלמדים שאם השיטה הכתובה בתורה בלתי אפשרית בפועל (כמו נידון בספינה בורחת), מותר בכל דרך אחרת.\\n\\nוהשרשרת הגיעה לשיאה הרגשי במצוות הצדקה: פתוח תפתח — גם לעניי עיר אחרת. נתון תתן — גם מתנה קטנה. העבט תעביטנו — ללוות לעני גם אם ברור שלא יחזיר, כדי לשמור על כבודו, בלי שהוא ירגיש שזו צדקה גלויה. כל השרשרת הזאת, מציפור קטנה ועד הלוואה לעני, מלמדת עיקרון אחד: החוק היבש הוא רק ההתחלה — התורה דורשת תמיד עוד צעד של רגישות ואנושיות.'},
    {id:'story_em11', title:'איסור ורב ספרא, וצער בעלי חיים מהתורה', range:'סוגיות ס״ב–ע׳ (דף ל״א ע״ב – ל״ג ע״א)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',62,70),
      text:'סיפור אמיתי פתח את הדיון: איסור ורב ספרא, שותפים עסקיים, חילקו כספים לפני שניים בלבד מתוך שלושה אנשים — לא בית דין רשמי. ויכוח ער התפתח: האם זה מספיק, כי כל אחד רק לוקח את החלק שכבר שלו? מכאן עברתם למשנה חדשה: בהמה ברפת שלה — פטור; ברשות הרבים — חייב; בבית הקברות — כהן פטור. ולמדתם שההבדל בין פריקה (בחינם) לטעינה (בשכר) מוביל לשאלה גדולה: האם צער בעלי חיים הוא בכלל חובה מהתורה?\\n\\nרבא בנה הוכחה עדינה ויפה מתוך הניתוח ההלכתי עצמו, וחמש הוכחות נוספות (בהמת גוי, יין נסך, שונא ואוהב, רובץ ולא רבצן) כולן נבדקו ונדחו או אושרו בזהירות — עד שהגעתם למסקנה: כן, צער בעלי חיים מהתורה. הפרק נחתם בפרט מרגש: אחרי שעוזרים לפרוק או לטעון, חובה ללוות את הבהמה עד מרחק של פרסה שלמה — לא עזרה רגעית, אלא מחויבות ממושכת, גם אם מגיע עליה שכר.'},
    {id:'story_em12', title:'אבדתו ואבדת רבו — וסיום הפרק', range:'סוגיות ע״א–ע״ג (דף ל״ג ע״א – ל״ג ע״ב)', chapter:'eilu_metzios', sugyas: sugyaRangePfx('em_sugya',71,73),
      text:'המשנה האחרונה של הפרק קבעה סדר קדימויות מפתיע: האבידה שלך עצמך קודמת לאבידת אביך או רבך. אבל בין אב לרב — הרב קודם! כי האב מביא אותך לחיים הגשמיים, והרב לחיי העולם הבא. ואז שאלתם: מי בכלל נחשב רבו? שלושה תנאים נחלקו, מרבי מאיר המחמיר (רק מי שלימד הבנה עמוקה) ועד רבי יוסי המקל (אפילו הסבר קטן אחד מספיק) — ורבא עצמו סיפר שרב סחורה נחשב רבו רק בזכות שהסביר לו מהי כף לניקוי סיר!\\n\\nופגשתם סיפור אנושי נוגע ללב: רב חסדא ורב הונא נפגעו זה מזה במילים חדות — ובמקום לריב, שניהם צמו ארבעים תעניות מרוב צער. הפרק כולו נחתם בברייתא המפורסמת על מקרא, משנה ותלמוד — ובעצה הידועה: לעולם הוי רץ למשנה יותר מן התלמוד, כדי לא לשכוח את הבסיס גם כשמתעמקים בסברה. ועם מילות הנחמה ונראה בשמחתכם... והם יבושו — מסתיים כאן כל פרק אלו מציאות. הדרן עלך!'},
    {id:'story_hz1', title:'מטבע כקניין — מי באמת המטבע?', range:'סוגיות א׳–ו׳ (בבא מציעא, דף מ״ד ע״א – מ״ד ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',1,6),
      text:'הפרק נפתח בשאלה מרתקת: מתי המילה ״רבי״ ומתי ״רבי בנו״ מתכוונת לאותו אדם עצמו, ברגעים שונים של חייו — ילדותו וזקנתו, כשדעתו עצמה השתנתה? משם עברתם לסיפור אמיתי: רב עצמו לווה זהובים מבת רבי חייא, והם התייקרו — האם זו כבר ריבית? דרך פרוטה, איסר ופדיון הבן גיליתם איך יחסי המטבעות עצמם הופכים להוכחה הלכתית, ועד מחלוקת בית שמאי ובית הלל על החלפת סלעי מעשר שני בדינרי זהב לנסיעה לירושלים — מחלוקת שמסתיימת בקושי כן שלא נפתר עד הסוף.'},
    {id:'story_hz2', title:'חליפין, קושיות, והחזרה בתשובה', range:'סוגיות ז׳–י״ב (בבא מציעא, דף מ״ו ע״א – מ״ז ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',7,12),
      text:'רב ולוי נחלקו האם מטבע יכול בכלל לבצע חליפין — קניין סמלי — ורב פפא עצמו חזר בו מדעתו הראשונה, בדיוק כמו שרבי עצמו שינה את דעתו בילדותו ובזקנתו. קושיית רבי אבא על פרוטטות ופועלים קיבלה שני יישובים שונים, ומשם המשכתם לחידה: האם פרוטטות (חתיכות מתכת) נחשבות ככלי? ריש לקיש הביא את האתגר האחרון — כיס מלא מעות פסולים — וסגר סופית את כל שאלת החליפין במטבע.'},
    {id:'story_hz3', title:'קניין סודר, נוסח השטר, ושאלה שנקטעת', range:'סוגיות י״ג–י״ט (בבא מציעא, דף מ״ז ע״א – מ״ז ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',13,19),
      text:'קניין סודר (בגד סמלי) הוביל אתכם לשאלה — של מי בדיוק הכלי בקניין כזה, עם קשר מפתיע לסיפור רות ובועז. חזרתם למחלוקת הכלי-או-פירות, ולמדתם איך נוסח השטר המשפטי עצמו משקף הכרעה הלכתית במילה אחת. המשנה הפותחת את הפרק — מה בדיוק הוא ״אסימון״ (מטבע בלי צורה) — נפגשה שוב, ומשם צללתם ליסוד הענק של הפרק כולו: האם כסף קונה מהתורה, או שצריך גם ״משיכה״ בפועל? רבי שמעון וחכמים נחלקו מי יכול לחזור בו מעסקה, ורב חסדא פתר זאת בחידוש — אבל הדף נקטע ממש באמצע שאלת ״מי שפרע״, שאלה על מי שמפר את דיבורו.'},
    {id:'story_hz4', title:'מי שפרע, והאמינות של מילה', range:'סוגיות כ׳–כ״ד (בבא מציעא, דף מ״ח ע״א – מ״ח ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',20,24),
      text:'רבא השלים את הכלל שנקטע: דיבור וכסף ביחד הם שמחייבים מוסרית גם בלי קניין פורמלי, והוכיח זאת מפסוק מדויק. סיפור על הבלן והספר הראה דוגמה משירות היומיום, שהובילה לתפנית מפתיעה בדעת רבי יוחנן עצמו. ומשם לדוגמה חיה: רבי חייא בר יוסף והמלח — סיפור אמיתי שחושף מהו בדיוק דין ערבון (מקדמה), והאם מי שמפר הסכם כזה נחשב ״מי שפרע״.'},
    {id:'story_hz5', title:'קרקע מול מטלטלין, ומשכון שלא כפי שחשבתם', range:'סוגיות כ״ה–ל׳ (בבא מציעא, דף מ״ח ע״ב – מ״ט ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',25,30),
      text:'גיליתם הבחנה יסודית: למה תשלום חלקי סתמי קונה קרקע במלואה, אבל לא מטלטלין (חפצים ניידים)? אותה שאלה בדיוק חזרה סביב משכון ושמיטה — האם משכון נחשב כמו חוב שנשמט, או שזו מחלוקת נפרדת לגמרי? רב כהנא והפשתן לימדו שדיבור בלי כסף בכלל יכול לחסר ״אמנה״ (אמון הדדי) — וכך נפתח נושא האסמכתא (התחייבות מותנית) עם ההבחנה המכרעת של אביי: מתי בדיוק משתנה ההסתמכות של הצד השני על ההבטחה.'},
    {id:'story_hz6', title:'אסמכתא, גניבה, ועלייה מושכרת', range:'סוגיות ל״א–ל״ו (בבא מציעא, דף מ״ט ע״א – מ״ט ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',31,36),
      text:'מתנה קטנה מול מתנה גדולה הוסיפה הוכחה נוספת למעשר ותרומה, ואז סיפור השומשמין חשף מה קורה כשקונה מסרב לקחת בחזרה את כספו אחרי גניבה. רב טבות עצמו סיפר גרסה בגוף ראשון לסיפור — ובסבב הבא התברר שהוא מכחיש את מה שסיפר! שתי מסירות סותרות הוצגו בכנות, בלי לטשטש את הסתירה. חזרתם אל יסוד הפרק דרך העלייה המושכרת — כסף, משיכה, וסיפור חיטים שנשרפו — והמשכתם ליין שעלול להיחרם, עם משיכה סימטרית שחלה גם על לקוחות.'},
    {id:'story_hz7', title:'כמה זה שישית? — מחלוקת המדידה', range:'סוגיות ל״ז–מ״א (בבא מציעא, דף מ״ט ע״ב – נ׳ ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',37,41),
      text:'נגד מה בדיוק מודדים ״שישית״ אונאה (הטעיה במחיר)? רב ושמואל נחלקו, ופענוח המספר עשרים וארבע חשף אי-סימטריה מפתיעה בין קונה למוכר. אותו דפוס נבדק שוב דרך מספרי רבי טרפון, ושיטת רב החזיקה מעמד. לבסוף הגעתם לשאלה מעשית: מתי בדיוק חלה מחילה על פער קטן במחיר, והאם זה תלוי בזמן שעבר.'},
    {id:'story_hz8', title:'סוחרי לוד, וההלכה הסופית באונאה', range:'סוגיות מ״ב–מ״ה (בבא מציעא, דף נ׳ ע״א – נ׳ ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',42,45),
      text:'סיפור סוחרי לוד ולמה חזרו בהם מעסקה הביא הוכחה מתוחכמת, אבל הדף נקטע באמצע. תיקון החישוב גילה שדווקא שמחת הסוחרים עצמה פותרת שאלה אחרת, ואז הגמרא שאלה בפירוש — מי בכלל רשאי לבטל עסקה, ולמה זה לא קרה כאן. רבא סיכם הכול בפסיקה סופית: אבן דרך אמיתית בהלכות אונאה, שחזרה והשלימה גם את מה שהיה קטוע קודם.'},
    {id:'story_hz9', title:'חמור, משי, ספסרים, ותנאי נגד אונאה', range:'סוגיות מ״ו–נ״ב (בבא מציעא, דף נ״א ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',46,52),
      text:'סיפור החמור הראה שהסיבה שאין בו אונאה פשוטה מהצפוי: הקונה בודק מיד, בעוד המוכר קונה במקרה. קשרי המשי לימדו מתי אין בכלל דין אונאה, בזכות תחבולה חכמה של הקונה. משם פגשתם את הספסר (סוחר ממהר) ושני פירושים הפוכים לגמרי לאותו כלל — ויתור מדעת, או דווקא הגנה נוספת — ואת מחלוקת ארבעת החכמים (זב״ש) על מקור המשנה עצמה. הפרק נסגר בשאלה עמוקה: האם בכלל אפשר להתנות מראש נגד דיני אונאה?'},
    {id:'story_hz10', title:'ניסוח מדויק, אמון בעסקים, ומשקל המטבע', range:'סוגיות נ״ג–נ״ט (בבא מציעא, דף נ״א ע״ב – נ״ב ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',53,59),
      text:'רב ענן חידד שהניסוח המדויק קובע הכול — ״אין לך עליי״ שונה לגמרי מ״אין בו״. אביי ורבא הציעו שני פתרונות שונים להתנגדות מהברייתא (סתם מול מפורש), ומשם עברתם ל״נושא ונותן באמנה״ — איך לא לערבב שתי שיטות תשלום, ואיך בכלל מחזירים הוצאות אמיתיות. אביי ורבא גילו שמילה אחת במשנה היא שם מטבע (״רובע״) ולא שבר כמשוער, ואז בדקתם מקרוב: דווקא שחיקה כבדה היא זו שמבטלת את הסכנה במטבע.'},
    {id:'story_hz11', title:'ניקוב, מידת חסידות, ותערובת מעשר', range:'סוגיות ס׳–ס״ה (בבא מציעא, דף נ״ב ע״ב – נ״ג ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',60,65),
      text:'ההבדל בין ניקוב באמצע מטבע לניקוב מן הצד נבחן מקרוב, ואביי ורבא הסבירו למה דווקא שומת מטבע תלויה במומחה ומיקום — שלא כמו בגד. רב חסדא לימד משהו יפה: יש גבול חוקי לתביעה על תרעומת, ומעבר לו — זו רק ״מידת חסידות״, רצון טוב שמעבר לדין. רב פפא וחזקיה דנו במתח בין המחיר האמיתי לדין הדתי, והסוגיה שסגרה את דיני המטבע הפגום הבהירה: לא מזלזלים בחומרה, פשוט לא מכפילים אותה. משם נפתח נושא חדש — ״דבר שיש לו מתירין״ — למה מעשר קטן לא נעלם בקלות גם בתוך תערובת גדולה.'},
    {id:'story_hz12', title:'שלוש דרכים שלא עבדו, וחומש מבפנים', range:'סוגיות ס״ו–ע׳ (בבא מציעא, דף נ״ג ע״א – נ״ד ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',66,70),
      text:'גיליתם למה אי אפשר לפתור את בעיית התערובת בטריק, בדמאי, או באיסר חסר-ערך — שלוש דרכים, שלוש דחיות. רבא הסביר למה הדין נשאר בתוקפו גם בלי חומות ירושלים (אחרי החורבן), ורבינא פתר שאלה על ה״חומש״ (תוספת חמישית) מתוך משנה אחרת לגמרי, באישור תנאים.'},
    {id:'story_hz13', title:'חומש — חמישה פנים לאותה שאלה', range:'סוגיות ע״א–ע״ו (בבא מציעא, דף נ״ד ע״א – נ״ה ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',71,76),
      text:'האם החומש מעכב את הפדיון עצמו? רב פפא הפריד בין דין תורה לתקנת חכמים, ורבי יוחנן צמצם את דבריו לשבת בלבד. רבא איחד שלוש שאלות נפרדות — הקדש, תרומה ומעשר — תחת פסוק אחד, ואז נשאלה שאלה חדה: האם ההכפלה שיש בגזל חלה גם בהקדש (״חומש על חומש״)? שלושה חכמים נחלקו האם יש בכלל שלב אמצעי, ורבא הכריע בדקדוק לשון. ברייתא סגרה את כל הדיון באישור מפורש, וחזרתם לבדוק — באמת כבר למדנו את זה? לא בדיוק: המשנה חוזרת על שיעורים ידועים מסיבה חדשה.'},
    {id:'story_hz14', title:'פרוטות, רשימות, וחיזוק דברי חכמים', range:'סוגיות ע״ז–פ״ד (בבא מציעא, דף נ״ה ע״א – נ״ו ע״א)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',77,84),
      text:'רב כהנא ולוי נחלקו — האם יש בכלל אונאה על סכום זעיר כמו פרוטה? ארבע שאלות נשאלו על רשימות התנא ולוי, מה כלול ומה לא, ובדקתם את ההבדל בין חולין לקדשים. שיטת רב קטינא על ״פותחים או ממשיכים״ דויקה מחדש, ואז עלתה שאלה גדולה: קושיית רבי אלעזר על חיזוק דברי חכמים כשל תורה, מתוך סיפור גט שהגיע ממדינת הים. רב ששת הקשה קושיות חדות על כך, ויושבו, ורב יוסף לימד הבחנה מעשית: קל בדין הפדיון, מחמיר באכילה. אביי ורבא העריכו מחדש ויכוח ישן על חיזוק דברי חכמים.'},
    {id:'story_hz15', title:'ידו, חיטים בקרקע, וביטול מקח בהקדש', range:'סוגיות פ״ה–צ״א (בבא מציעא, דף נ״ו ע״ב – נ״ז ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',85,91),
      text:'מקור ארבעת הפטורים מאונאה חשף שגם לפרוטה יש אונאה, ורבה בר ממל אתגר את הדרשה עצמה — האם כל ״ידו״ שבתורה פירושו יד ממש? רבי זירא שאל האם יש בכלל אונאה בשכירות, ואביי קבע כלל יפה: שכירות נחשבת כמכירה-ליומה. רבא שאל שלוש שאלות קשורות על חיטים שזרועים בקרקע — חפץ או קרקע? — וסיים בתיקו כן, הודאה כנה שאין תשובה. רבי אמי פתח נושא חדש: אין אונאה, אבל האם יש ביטול מקח (ביטול עסקה) בהקדש ובקרקע? רבי יונה ורבי ירמיה נחלקו בהיקף, ושלוש פרשנויות שונות נבדקו לשאלה האם תשלום ההפרש הוא מהתורה או מדרבנן.'},
    {id:'story_hz16', title:'ריבית בהקדש, ודרשה שחוזרת שלוש פעמים', range:'סוגיות צ״ב–צ״ט (בבא מציעא, דף נ״ז ע״ב – נ״ח ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',92,99),
      text:'ברייתא הקשתה על רב חסדא: למה דווקא בהקדש אין סימטריה בין ריבית לאונאה? רב הושעיה ורב פפא הביאו שתי דוגמאות אמיתיות לאיך בכלל נראית ״ריבית של הקדש״. גיליתם דרשה אחת — ״כלל ופרט וכלל״ — שחוזרת שלוש פעמים ומוציאה הקדש וקרקע מכפל, ממשנה ד׳ וה׳, ומשבועת שומר חינם. שקלי בני העיר שנגנבו בדרך הציתו ויכוח בין שמואל, רבה ורבי יוחנן, ופועל שאין לו שכר שבת העלה קושיה ששתקה את רבה — עד שקניין מסוים פתר אותה. רבי יצחק בר אבא זיהה טעות הגיונית הפוכה (״כלפי לייא״), והברייתא תוקנה. רבי יהודה הרחיב את הפטור מאונאה לספר תורה, מרגלית וסוס מלחמה — דברים שאין להם מחיר — וחכמים הגדירו גבול. ומשם נפתח נושא חדש וחמור: המקור לאונאת דברים (פגיעה במילים), דרך ״פה שאכל טריפות״.'},
    {id:'story_hz17', title:'אונאת דברים, תמר, ותנור של עכנאי', range:'סוגיות ק׳–ק״ו (בבא מציעא, דף נ״ח ע״ב – נ״ט ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',100,106),
      text:'למדתם שאונאת דברים חמורה אפילו מאונאת ממון, כי זה ״דבר המסור ללב״ שרק ה׳ יודע עליו. הגמרא לימדה: להלבין פני אדם ברבים (לביישו בפומבי) חמור כמו שפיכות דמים — אחד משלושה חטאים ש״יורד ואינו עולה״. סיפור תמר וה״כבשן האש״ הראה עד כמה רחוק צריך ללכת כדי לא לבייש אחרים בפומבי, גם במחיר אישי גבוה. למדתם גם על אונאת אשתו וחשיבות הזהירות המיוחדת כלפיה, ועל כך ש״שערי אונאה לעולם לא ננעלים״ — יחד עם גזל ועבודה זרה. ואז הגעתם לאחד הסיפורים הכי מפורסמים בכל הש״ס: תנורו של עכנאי. ראיתם את המחלוקת נפתחת, שני מופתים שנדחו, קירות בית המדרש הנוטים לצד אחד, בת קול משמים — ואת תשובתו המכרעת של רבי יהושע: ״לא בשמיים היא״.'},
    {id:'story_hz18', title:'נידוי, אימא שלום, וסוף הפרק', range:'סוגיות ק״ז–קי״ג (בבא מציעא, דף נ״ט ע״ב – ס׳ ע״ב)', chapter:'hazahav', sugyas: sugyaRangePfx('hz_sugya',107,113),
      text:'ראיתם מה עושים כשצריך להודיע חדשות קשות — איך הנידוי עצמו נמסר, ברגישות אך בנחישות. סיפור אימא שלום ושערי אונאה חשף זווית אישית ומרגשת לתוך הסיפור הגדול. למדתם שאסור לפגוע בגר (מי שהתגייר), דרך שלושה ושני לאווים שונים בתורה, ואת האיסור לערבב יבולים משתי שנים שונות. פגשתם את משקעי היין ואת רבא שמחזיר בעצמו יין לחנות, ואת כללי חלוקת ממתקים, הורדת מחירים ומיון קטניות בשוק. הפרק מסתיים באיסור פירכוס (שינוי מראה למטרת הטעיה) — דרך סיפורו של העבד שצבע את שיערו כדי להיראות צעיר יותר — חותם יפה ומפתיע לכל הפרק.'},
    {id:'story_en1', title:'נשך ותרבית — תמיד ביחד', range:'סוגיות 1–4 (בבא מציעא, דף ס׳ ע״ב – ס״א ע״ב)', sugyas: sugyaRangePfx('en_sugya', 1, 4), chapter:'eizehu_neshech',
      text:'הפרק נפתח בשאלה עקרונית: המשנה נותנת שתי דוגמאות — נשך (ריבית במזומן) ותרבית (ריבית בסחורה) — ורבא מוכיח שאי אפשר למצוא מקרה של אחד בלי השני; הם תמיד מגיעים יחד, ולכן המשנה בכלל לא מתכוונת לחלק ביניהם למקרים נפרדים.\n\nמכאן פנתה הגמרא לשאלת-מקור: מאיפה בדיוק לומדים כל הרחבה של איסור הריבית — נשך על אוכל, ריבית על כסף, ואפילו איסור על המלווה עצמו ליטול? כל הרחבה כזו נדרשת מפסוק משלה.\n\nואז עלתה שאלה גדולה יותר: למה בכלל צריך שלושה לאווין נפרדים — רבית, גזל, ואונאה — אם לכאורה אפשר ללמוד אחד מהשני? רבא מראה שכל אחד מהם מלמד משהו שהאחרים לא יכולים. ולבסוף, פסוק נוסף על ״כובש שכר שכיר״ (המעכב שכר פועל) התברר כמלמד שתי עבירות נפרדות בבת אחת — לא רק אחת.'},
    {id:'story_en2', title:'ציצית, משקלות, ויציאת מצרים', range:'סוגיות 5–9 (בבא מציעא, דף ס״א ע״ב – דף ס״ב ע״א)', sugyas: sugyaRangePfx('en_sugya', 5, 9), chapter:'eizehu_neshech',
      text:'ממשיכים באיסורים של כנות: ״לא תגנובו״ מלמד שאפילו הכנת כלי-רמאות (למשל משקולת חסרה שנטמנה מראש) כבר יוצרת חיוב, עוד לפני שמשתמשים בה בפועל. ״לא תעשו עוול״ מרחיב את אותו עיקרון למידה, למשקל, ולמשורה הקטנה ביותר — עם קל-וחומר שמלמד שאם קפדנות נדרשת גם במידות הקטנות, קל וחומר במידות הגדולות.\n\nנקודה מרגשת: הגמרא קושרת בין ריבית, ציצית ומשקלות דווקא ליציאת מצרים — כולן עבירות של רמאות נסתרת שרק הקב״ה באמת יודע עליהן, בדיוק כפי שרק הוא ידע מה קרה באמת במצרים.\n\nלבסוף חזרתם לשאלת הריבית עצמה: יש הבדל בין ״ריבית קצוצה״ (איסור תורה מלא) ל״אבק ריבית״ (איסור מדרבנן, קל יותר) — ונחלקו רבי אלעזר ורבי יוחנן האם אפשר להוציא ריבית קצוצה בכפייה דרך בית דין.'},
    {id:'story_en3', title:'קיתון מים אחד, ושני הולכים בדרך', range:'סוגיות 10–13 (בבא מציעא, דף ס״ב ע״א – דף ס״ב ע״ב)', sugyas: sugyaRangePfx('en_sugya', 10, 13), chapter:'eizehu_neshech',
      text:'פגשתם את אחד הסיפורים המפורסמים בכל הש״ס: שני אנשים הולכים במדבר, ולאחד יש קיתון מים שמספיק רק לאחד מהם לשרוד. בן פטורא אומר: עדיף ששניהם ישתו וימותו ביחד, ולא שאחד יראה את חברו מת. רבי עקיבא חולק בתוקף: ״חייך קודמים לחיי חברך״ — הפסוק עצמו קובע שהחיים שלך באים קודם.\n\nמכאן המשכתם לנושא ריבית שכבר התקבלה: מה קורה לכסף ריבית שעבר בירושה לילדים? ההבחנה המעניינת היא בין חפץ מזוהה (שצריך להחזיר) לכסף סתמי (שמתערבב ואי אפשר להחזיר בדיוק). ואפילו אחרי שהריבית כבר נגבתה בפועל — יש חובה להחזיר אותה, ורב ספרא קבע כלל כולל: מה בדיוק בית דין רשאי לכפות להחזיר ומה לא.'},
    {id:'story_en4', title:'חיטים, יין, שמן — ושאלת השוק', range:'סוגיות 14–19 (בבא מציעא, דף ס״ב ע״ב – בבא מציעא, דף ס״ג ע״ב)', sugyas: sugyaRangePfx('en_sugya', 14, 19), chapter:'eizehu_neshech',
      text:'משל המשנה (אדם קונה חיטים במחיר נמוך על תנאי שישלם בחזרה ביין) נבחן מכל זווית: מה אם אין לו בכלל יין? רבה ואביי מתמודדים עם הקושי, עד שברייתא של רבי אושעיא מלמדת כלל רחב יותר — אותו עיקרון חל גם על חיטים, יין ושמן יחד, ורבא מיישב את כולם בבת אחת.\n\nמכאן עברתם לנושא ״אמנה״ — מתי מותר לסכם תשלום עתידי בפירות (מותר) ומתי זה נחשב הלוואה בכסף (אסור)? ברייתא נוספת שואלת מי בעצם ״אוכל את הפירות״ — המוכר או הקונה — וממנה זרם סיפור אמיתי על בייתוס בן זונין וחכמים.\n\nוהגעתם לשאלה המעשית ביותר: מותר לקבוע מראש מחיר לפי שער השוק הנוכחי, גם אם עוד אין לך בכלל את הסחורה? רבא מתיר באומץ, וחכמים מקשים עליו קושיות חדות.'},
    {id:'story_en5', title:'תשלום מראש — מתי זה לא ריבית', range:'סוגיות 20–22 (בבא מציעא, דף ס״ג ע״ב – ס״ד ע״א)', sugyas: sugyaRangePfx('en_sugya', 20, 22), chapter:'eizehu_neshech',
      text:'שלושה מקרים מראים מתי תשלום-מראש בהנחה הוא לגיטימי ומתי הוא ריבית אסורה בתחפושת: קודם כל, צריך ״להיתחזות לבי דרי״ — כלומר המחיר המוקדם צריך לשקף מחיר שוק אמיתי וידוע, לא המצאה. אחר כך פגשתם כלל-על שמסכם את כל סוגיית הריבית עד כה, עם מקרה מעשי של סוחר שעווה שמוכר בהקפה.\n\nולבסוף — ״טופיינא״, תוספת כסף חשודה שמופיעה בהלוואה. הגמרא שוקלת: האם זו תוספת ריבית אסורה, מתנה תמימה, או אולי בכלל כיסוי מתוחכם על גזלה? שלוש אפשרויות שונות לגמרי לאותה תופעה חיצונית.'},
    {id:'story_en6', title:'דלועים, חלב, וחבית יין שנשברה', range:'סוגיות 23–28 (בבא מציעא, דף ס״ד ע״א – ס״ה ע״א)', sugyas: sugyaRangePfx('en_sugya', 23, 28), chapter:'eizehu_neshech',
      text:'סדרה של תעלומות קטנות: ״קרי קרי״ של רב כהנא (מה בדיוק הוא התכוון?), דיני ״כלל ופרט״ בחליבת עיזים וגזיזת רחלים (מה נכלל ומה לא), וחידוד הסיכון במכירת חבית יין על תנאי — ארבעה זוז שמראים הבדל בין סיכון מאוזן לחד-צדדי.\n\nואז שני מקרים אנושיים ממש: מי שהלווה כסף לחברו ודר בחצרו בחינם — זה ריבית נסתרת, ורב נחמן מחדש בדיוק למה. ומי שאומר ״הלוויני כסף ובינתיים דור בחצרי״ — יש כאן שתי גרסאות שונות של הסיפור, עם היקפי איסור שונים. הפרק נסגר בסיפור אנושי: רב יוסף בר חמא מודה בפה מלא שטעה.'},
    {id:'story_en7', title:'כמה מחזירים, ולמה שכירות שונה', range:'סוגיות 29–32 (בבא מציעא, דף ס״ה ע״א – ס״ה ע״ב)', sugyas: sugyaRangePfx('en_sugya', 29, 32), chapter:'eizehu_neshech',
      text:'כשבית דין כבר כפה להחזיר ריבית — השאלה הבאה היא כמה בדיוק מחזירים: רק את ההפרש, או הכול? אביי ורבא נחלקים, ונבחן בשלושה מקרים שונים (חיטים, גלימה, חצר).\n\nואז משנה מפתיעה: מותר להוסיף תשלום תמורת תשלום מוקדם בשכירות, אבל אסור באותו דבר בדיוק במכר! ההסבר: שכירות משתלמת רק בסוף התקופה, ולכן תשלום מוקדם הוא הלוואה אמיתית שמצדיקה תוספת; מכר משתלם מיידית, ושום תוספת לא לגיטימית.\n\nנושא ״טרשא״ (מכירה במחיר יחיד סתמי, בלי לפרט לכל פריט) נפתח בחדות: רב נחמן, רב פפא, והאתגר החריף של רב ששת.'},
    {id:'story_en8', title:'מי באמת אוכל את הפירות', range:'סוגיות 33–35 (בבא מציעא, דף ס״ה ע״ב)', sugyas: sugyaRangePfx('en_sugya', 33, 35), chapter:'eizehu_neshech',
      text:'חזרתם לדייק את שאלת ״מי אוכל פירות״ מזווית חדשה: ארבע ניסוחים שונים במקצת של אותה עסקה מובילים לארבעה דינים שונים — ניסוח מדויק משנה הכול. מכאן לשאלה מעשית: מה קורה כשממשכנים בית או שדה — האם מחשבים לפי מחיר קבוע שנקבע מראש, או לפי שווי השוק האמיתי? ולבסוף, מקרה עדין: מי שאמר ״לכשיהיו לי מעות אשלם״ — האם זה מישהו שהתנה מראש, או מישהו שהציע את זה מרצונו החופשי? ההבדל קובע אם יש כאן ריבית אסורה.'},
    {id:'story_en9', title:'שטר קרוע, ואומץ מול כבוד', range:'סוגיות 36–39 (בבא מציעא, דף ס״ו ע״א)', sugyas: sugyaRangePfx('en_sugya', 36, 39), chapter:'eizehu_neshech',
      text:'סיפור מרגש: אדם שמא גוסס (״שכיב מרע״) ואשתו מנסים להבין מה היה כוונתו האמיתית בדבריו האחרונים — ״פטומי מילי״ (דברי ניחומים בעלמא) או משהו מחייב יותר? ואז סיפור של אומץ אמיתי: רב יהודה קורע בפומבי שטר-ריבית לפני ראש הגולה עצמו — לא מפחד לעמוד על האמת גם מול סמכות גבוהה.\n\nהפרק מסתיים בשאלה תיאורטית-משפטית חשובה: ״אסמכתא״ — התחייבות שתלויה בתנאי לא-ודאי — האם היא בכלל קניין מחייב? רב נחמן עצמו חוזר בו מדעתו הקודמת, ומניומי מאתגר אותו בחדות.'},
    {id:'story_en10', title:'בין מעכשיו לבושה', range:'סוגיות 40–43 (בבא מציעא, דף ס״ו ע״ב)', sugyas: sugyaRangePfx('en_sugya', 40, 43), chapter:'eizehu_neshech',
      text:'ממשיכים את דיון האסמכתא: האם זה ״קני מעכשיו״ (קניין מיידי ומחייב) או רק ״מבושה בלבד״ (מניעה חברתית, לא חיוב אמיתי)? רב פפא נבחן במבחן התנהגות אמיתי: האם הוא שותה שכר בעצמו, או מעדיף ״להפוך בזוזי״ (לעסוק בכסף) — ומה זה מגלה על כוונתו האמיתית.\n\nנושא ״עידי עידית״ (שדה שהוצפה) מראה את המתח בין התחייבות מדויקת לבין מציאות משתנה. והשאלה החותמת: האם מחילה בטעות (למשל על ערך קרקע שהתברר כשונה ממה שחשבו) היא בכלל מחילה אמיתית? ״הדרא ארעא והדרי פירי״ — חוזרת הקרקע וחוזרים הפירות.'},
    {id:'story_en11', title:'אונאה, נדוניה, ומשכנתא', range:'סוגיות 44–48 (בבא מציעא, דף ס״ו ע״ב – בבא מציעא, דף ס״ז ע״ב)', sugyas: sugyaRangePfx('en_sugya', 44, 48), chapter:'eizehu_neshech',
      text:'שתי ״ראיות״ שנראות משכנעות לגבי כלל הריבית — אחת מדיני אונאה ואחת מדיני אילונית — מתבררות שתיהן כלא-באמת-ראיות, כל אחת מסיבה אחרת. ואז סיפור אמיתי: תשובה מעורפלת (״את ונוולא אחי״) במכירת קרקע, שמלמדת קושיה מקבילה חשובה על משכנתא.\n\nסיפור נוסף של רבינא והיתומים ממחיש מתי בית דין באמת מוציא כסף מהמלווה ומתי לא. ולבסוף — ההבחנה בין ״נכייתא״ (הנחה) ל״קיצותא״ (חיתוך קבוע), וכיצד משכנתא משפיעה על דיני ירושה, בכורה ושמיטה.'},
    {id:'story_en12', title:'שדה אחוזה, וכללי רב אשי', range:'סוגיות 49–53 (בבא מציעא, דף ס״ז ע״ב – ע״ב)', sugyas: sugyaRangePfx('en_sugya', 49, 53), chapter:'eizehu_neshech',
      text:'ניסוחים מדויקים כמו ״איזיל ואייתי זוזי״ (אלך ואביא כסף) נבחנים מול המקרה המקביל של ״שדה אחוזה״ במקרא. רב אשי מסכם שני כללים חשובים: ברירת המחדל של משך משכנתא (שנה אחת), ומשמעות המילה ״משכנתא״ עצמה.\n\nרבא פוסל שלושה מנהגים מקומיים שנראו לו כריבית נסתרת — טרשי פפונאי, שטרי מחוזנאי, וחכירי נרשאי (תחבולת משכון-וחכירה-חוזרת). לבסוף, ״כפועל בטל״ — למה צריך שתי ברייתות נפרדות, שכל אחת מלמדת סיבה אחרת לאותו דין.'},
    {id:'story_en13', title:'עיזים, תרנגולת, וסיפור רבי אלעזר', range:'סוגיות 54–59 (בבא מציעא, דף ס״ח ע״ב – בבא מציעא, דף ס״ט ע״א)', sugyas: sugyaRangePfx('en_sugya', 54, 59), chapter:'eizehu_neshech',
      text:'שאלה מעשית: כמה בדיוק שכר מגיע למי ששומר עיזים, רחלים או עגל עם אמו — ומחלוקת בין רבי מאיר, רבי יהודה ורבי שמעון בר יוחאי על השיעור. מקרה פרטי של תרנגולת שהטילה שני אפרוחים ממחיש את אותה מחלוקת. מנהג המדינה קובע גם את ״שכר כתף״ (הובלה), ונשארת שאלה פתוחה וכנה על בעלות על גללי הבהמה.\n\nשלוש הלכות של רב נחמן על חלוקת שכר-והפסד, ושטר שלא היה ברור מספיק, מובילות לשאלה על ״מותר שליש בשכרך״ (האם מותר להבטיח תשלום קבוע למפטם עגל). והפרק נחתם בסיפור חם: רבי אלעזר מהגרוניא ועצת אשת האריס הפיקחית, שמלמדת את ההבדל בין פועל שכיר לשותף משקיע אמיתי.'},
    {id:'story_en14', title:'כמה זמן, ומי משלם על מה', range:'סוגיות 60–65 (בבא מציעא, דף ס״ט ע״א – דף ע׳ ע״א)', sugyas: sugyaRangePfx('en_sugya', 60, 65), chapter:'eizehu_neshech',
      text:'כמה זמן באמת צריך לטפל בבהמה שהוערכה (למשל פרה שקיבלה מחיר קבוע), ולמה יש הבדל בין חמורות לגדרות? מחלוקת על טיפול בוולדות, עם קושיית אביי ושיטתו של רב מנשיא בר גדא. שני שותפים, שני מקרים — כסף דורש הסכמה מפורשת, יין לא — וכלל מדויק שמסביר למה.\n\n״לא משכירים כסף״ אך שכר-אמירה (עצה/המלצה) כן מותר, עם סיפור אישי של רב חמא ורבא. ״מפריז על שדהו״ (מוכר במחיר מופרז כדי להרוויח) — מותר בשדה, אבל אסור בחנות או בספינה, עם חריגים זהירים של רב נחמן. ולבסוף, ״אגרא ופגרא״ — האם מותר לקבל גם שכר וגם פיצוי על נזק יחד, עם פתרונו של רב ששת.'},
    {id:'story_en15', title:'כסף יתומים, ודוד הנחושת', range:'סוגיות 66–69 (בבא מציעא, דף ע׳ ע״א – בבא מציעא, דף ע׳ ע״ב)', sugyas: sugyaRangePfx('en_sugya', 66, 69), chapter:'eizehu_neshech',
      text:'שאלה רגישה: מותר להלוות בריבית את כספם של יתומים קטנים, כדי שלא יפסידו מערך הכסף היורד? רב ענן, רב נחמן, וסיפור חם על דוד נחושת שמוצא פתרון יצירתי. מחלוקת על ״קרוב לשכר ורחוק להפסד״ מראה הבדל בין רשע לחסיד — ולמה דווקא ליתומים יש התחשבות מיוחדת.\n\nרבה שואל את רב יוסף איך בדיוק עושים זאת בפועל, ורב אשי משכלל את הפתרון המעשי. והגמרא שבה לשאלה עתיקה: למה דווקא במקרה הזה ולדות של בהמת גוי פטורים מבכורה — אביי ורבא מבררים.'},
    {id:'story_en16', title:'ריבית מגוי, וגר שהתגייר', range:'סוגיות 70–75 (בבא מציעא, דף ע׳ ע״ב – בבא מציעא, דף ע״א ע״א)', sugyas: sugyaRangePfx('en_sugya', 70, 75), chapter:'eizehu_neshech',
      text:'המלך שבור ואמא שלו מלמדים שכסף ריבית לא נשאר מבורך; ומתברר שלא רק שמותר ליטול ריבית מגוי — יש חובה ממש לעשות זאת (כדי לא ליצור קרבה חברתית מיותרת). הגבלת ״בכדי חייו״ קובעת עד כמה מותר, עם היתר רחב במיוחד לתלמיד חכם.\n\nסדר עדיפויות בהלוואה (מי קודם למי) מחודש על ידי רב נחמן, ולקח מוסרי חד: ״סמיות עיניהם של מלווי ריבית״ — נפילה כלכלית שאינה חוזרת וקמה. ולבסוף, שתי שאלות שאפילו רבי עצמו הודה בהן ״איני יודע״: מי קונה גר צדק למכירה, ומה דין גר תושב לעניין ריבית — ושתיהן מקבלות פתרון סופי.'},
    {id:'story_en17', title:'ערב למי, והכסף של הנכרי', range:'סוגיות 76–80 (בבא מציעא, דף ע״א ע״ב – ע״ב ע״א)', sugyas: sugyaRangePfx('en_sugya', 76, 80), chapter:'eizehu_neshech',
      text:'מי בדיוק הוא הלווה שמותר לערוב בעבורו בהקשר הגוי-ריבית? ומה קורה כשישראל מתווך בין שני לווים — מתי מותר ומתי אסור? שלושה ניסיונות עוקבים ליישב קושיה אחת — של רב הונא בר מנוח, רב פפא, ורב אשי — נדחים כולם אחד אחד, עד שגם ניסיון אחרון של רבינא (״זכיה מדרבנן כמו קטן״) נדחה. דוגמה יפה לכך שלפעמים הדרך הנכונה כוללת כמה ניסיונות כושלים לפני שמגיעים לתשובה האמיתית — או משאירים שאלה פתוחה בכנות.'},
    {id:'story_en18', title:'שטר ריבית, ותחבולת הפרדס', range:'סוגיות 81–87 (בבא מציעא, דף ע״ב ע״א – בבא מציעא, דף ע״ב ע״ב)', sugyas: sugyaRangePfx('en_sugya', 81, 87), chapter:'eizehu_neshech',
      text:'מתי בדיוק נהיה חוב של גוי ל״חוב של גר״ — לפני הגיור או אחריו? קנס על שטר שכתובה בו ריבית מפורשת, ואותו עיקרון בשטרי חוב מוקדמים. סיפור תחבולה חכמה בפרדס ממושכן, שבודק האם הכסף נגבה בפועל כהלוואה-בשטר או לא.\n\n״לא ניתן ליכתב כלל״ — מתי שטר בכלל ראוי להיכתב ומתי לא, עם עוד שני אתגרים מעניינים. ולבסוף, סוגיה שלמה על קביעת מחיר לפי שער השוק: כדורמוס (עיר מסחר גדולה) מול שוק עיירה קטנה, שוק ישן מול חדש, ולקוטות (אספנים עצמאיים) מול בעלי בתים — כולל סיפור על ״בני בי רב״ וחזרתו ההוגנת של רב הונא מדעתו הקודמת.'},
    {id:'story_en19', title:'חבילה בדרך, ורבא מתגונן', range:'סוגיות 88–93 (בבא מציעא, דף ע״ב ע״ב – בבא מציעא, דף ע״ג ע״א)', sugyas: sugyaRangePfx('en_sugya', 88, 93), chapter:'eizehu_neshech',
      text:'מי שמוביל חבילה ממקום למקום — מותר לקבל תוספת תשלום רק אם זה ברשות המוכר, לא ברשות הקונה, עם שני נימוקים שונים לגמרי להיתר הזה, כולל סיפור אישי של רב. השאלה מתרחבת: האם ההיתר הזה חל רק על תבואה, או גם על גרוטאות וסחורה אחרת? מחלוקת רב ושמואל על פרדיסא (רכישת יבול עתידי מראש) ועל שוורי המחרשה מראה שרק עבודה ממשית (לא רק המתנה) הופכת תוספת תשלום ללגיטימית.\n\nהפרק מסתיים ברגע אישי ומצחיק: החכמים עצמם מאתגרים את רבא — ״קא אכיל מר ריבית?!״ (אתה בעצמך אוכל ריבית?!) — ורבא נדרש להתגונן בעצמו.'},
    {id:'story_en20', title:'משכנתא, ודינא דמלכותא', range:'סוגיות 94–99 (בבא מציעא, דף ע״ג ע״ב – בבא מציעא, דף ע״ד ע״א)', sugyas: sugyaRangePfx('en_sugya', 94, 99), chapter:'eizehu_neshech',
      text:'סיפור אמיתי על רב מרי בר רחל, שמוכר לרבא בית שהתגלה כבר ממושכן — ולמה זה בכל זאת לא ריבית. רבא מברניש מאתגר על מכירת יין בתשרי שהופך לחומץ עד טבת, ורב אשי מיישב. סיפור על כד יין נוסף שניתן מרצון חופשי, לעומת זכות קרקע וצו מלכותי.\n\nרב פפא מאתגר בשאלת מס-גולגולת, והגמרא קובעת עיקרון יסודי: ״דינא דמלכותא דינא״ — חוקי המדינה מחייבים הלכתית. שלוש שיטות שונות בחיוב סוכן מתרשל (״אסמכתא — בידו או לאו בידו״), וסיטומתא — איך חותם מסחרי קונה שותפות.'},
    {id:'story_en21', title:'ביצים של יוצר, ונדוניה שהוזלה', range:'סוגיות 100–104 (בבא מציעא, דף ע״ד ע״א – בבא מציעא, דף ע״ד ע״ב)', sugyas: sugyaRangePfx('en_sugya', 100, 104), chapter:'eizehu_neshech',
      text:'האם מלאכה מתקדמת ״בידי אדם״ (בשליטתנו) או ״בידי שמים״ (מעבר לשליטתנו) — נבחן דרך ביצים של יוצר חרס, סיד בכבשן, וסיפור אישי: אמימר עצמו נוהג כרבי יוסי. מחלוקת על זכות לפסוק על הזבל, ושאלה מעניינת — למה בכלל חכמים חולקים על התנא קמא בעניין הזה.\n\nוסיפור אמיתי ומרגש: רב פפא, רבינא, ורב אשי מיישבים מקרה משפחתי אמיתי של נדוניה שערכה הוזל — שאלה שנוגעת ללב, לא רק לכיס.'},
    {id:'story_en22', title:'הלוואת קור חיטים, וריבית דברים', range:'סוגיות 105–110 (בבא מציעא, דף ע״ד ע״ב – בבא מציעא, דף ע״ה ע״ב)', sugyas: sugyaRangePfx('en_sugya', 105, 110), chapter:'eizehu_neshech',
      text:'ברייתא שנשמעת כסותרת את עצמה על הלוואת כור חיטים במחיר קבוע מתיישבת בפתרון חכם של רב ששת. יחס מיוחד להלוואת ״סאה בסאה״ — ומעניין: ה״הלכה כהלל״ שבכל זאת לא נוהגים לפיה בפועל. שמואל ופלפלין, וסיפור על אב שרצה ללמד את בניו לקח גדול תוך כדי עסקה קטנה.\n\nמשנה חדשה מלמדת חידוש מרתק: ריבית יכולה להיות גם ״ריבית דברים״ — מילים ומחוות בלבד, בלי שום כסף נוסף! רבי שמעון בר יוחאי ואביי מסבירים שאפילו דיבור אסור, ולקח מוסרי חד שמלמד שהלוואות בלי עדים (רק דיבור) עלולות ליצור מצב שבו ״שלושה צועקים ואינם נענים״ — זהו הסיום של הפרק, המלמד שהגינות בכסף היא גם הגינות באמון ובמילה.'},
    {id:'story_sa1', title:'שני אוחזין בטלית: שבועה, הודאה, והילך', range:'דף ב׳ ע״א – ד׳ ע״ב', sugyas: sugyaRangePfx('sa_sugya',1,8),
      text:'המסכת כולה נפתחת במחזה פשוט: שני אנשים אוחזים בטלית, וכל אחד טוען "אני מצאתיה" או "כולה שלי". גיליתם שהמשנה בכוונה כופלת את הטענות — פעם על מציאה, פעם על מקח וממכר — ומכל כפילות נלמד עיקרון אחר, כולל השאלה המפתיעה למה בכלל מותר להשביע שבועה כזאת, הרי בדרך כלל אסור להשביע שבועת שווא.\n\nמשם עברתם לעיקרון בן ננס: מתי שבועה אמיתית מועילה כשאין ודאות גמורה, ולשיטת סומכוס שמציעה פתרון שונה לגמרי — לפעמים פשוט חולקים בלי שבועה כלל, כי "ממון המוטל בספק חולקים". ולבסוף, המשנה והגמרא דנות ב"הילך" — כשהנתבע אומר "הנה, קח!", האם זה פוטר אותו משבועה, גם בקרקע וגם בכסף.', chapter:'shnayim_ochazin'},
    {id:'story_sa2', title:'ארבעה שומרים, רועה חשוד, ושבועת היסת', range:'דף ה׳ ע״א – ו׳ ע״א', sugyas: sugyaRangePfx('sa_sugya',9,17),
      text:'מכאן יצאתם לדיון גדול על ארבעת סוגי השומרים (חינם, שכר, שוכר, שואל) דרך ברייתת רמי בר חמא, ופגשתם מקרה חריג: רועה שכבר הוכח כגזלן — מי בכלל נשבע כשהנתבע עצמו אינו אמין? משם הגעתם לתקנת רב נחמן, שבועת היסת, שמחייבת שבועה גם על הכחשה מלאה, ממקור שונה לגמרי משבועת השומרים הרגילה.\n\nהפרק הזה גם חזר וביאר בדיוק את נוסח השבועה של המשנה הפותחת, ואת ההבחנה החשובה בין הלוואה לפיקדון כשבאים לבחון מי נחשב "חשוד על ממון". בסיום, הגמרא אספה שלוש ראיות נפרדות ששכנעו שאכן צריך שבועה — ואביי הציע טעם חדש משלו, שונה מכל מה שנאמר קודם.', chapter:'shnayim_ochazin'},
    {id:'story_sa3', title:'בית מרחץ שהוקדש, וקניין סודר', range:'דף ו׳ ע״ב – ח׳ ע״א', sugyas: sugyaRangePfx('sa_sugya',18,24),
      text:'נושא חדש נפתח: האם אפשר להקדיש קרקע בלי לתפוס אותה בפועל — ומכאן לשאלה אם בכלל אוחזים בטלית עצמה, או רק בשוליים שלה, ומה הקשר לקניין סודר (בו מעבירים בעלות דרך בגד). משם עברתם לחידוש מפתיע: אותה משנה בדיוק, רק הפעם על שטר משפטי, ולדיוק החשוב בין "טופס" (הנוסח הקבוע) ל"תורף" (הפרטים הייחודיים) שבמחלוקת רבי אלעזר ורבי יוחנן.\n\nהפרק מסתיים כאן בעיקרון שמאיר מחדש את כל הדיון: כש"יחלוקו" אומר המשנה, האם הכוונה לחלוקת ערך כספי, או לחיתוך פיזי ממש?', chapter:'shnayim_ochazin'},
    {id:'story_sa4', title:'מגו דזכי לנפשיה, רוכב ומנהיג, חצר מהלכת', range:'דף ח׳ ע״א – ט׳ ע״ב', sugyas: sugyaRangePfx('sa_sugya',25,33),
      text:'עיקרון חדש וחשוב נכנס לתמונה: "מגו דזכי לנפשיה זכי נמי לחבריה" — מי שיכול לזכות בשביל עצמו, יכול לזכות גם בשביל חברו. נבחנתם על גבול העיקרון הזה במקרה עדין שדורש כוונה הדדית אמיתית, ואז עברתם לדיון חדש: רוכב על בהמה מול מי שמנהיג אותה מבחוץ — מי מהם קונה אותה במציאה? התשובה תלויה אפילו באחיזה ברסן בלבד, ובשאלה אם מספיק שיכולת למשוך.\n\nסוגיה מרתקת נוספת בחנה האם חצר (שטח שבבעלותכם) יכולה לקנות עבורכם גם כשהיא בתנועה — למשל בהמה הנושאת כלים — והגיעה עד למבחן גבולי ממש: ספינה ששטה, או סל צף על המים, האם הם נחשבים "נחים" כמו חצר רגילה?', chapter:'shnayim_ochazin'},
    {id:'story_sa5', title:'מגביה מציאה לחברו, ארבע אמות, ושליחות לדבר עבירה', range:'דף ט׳ ע״ב – י״א ע״א', sugyas: sugyaRangePfx('sa_sugya',34,43),
      text:'חזרתם לעקרון המגו דרך מקרה חדש: מרים מציאה בשביל חברו — האם "זכה לי" מספיק, או שצריך משהו יותר? ואז למדתם עיקרון מפתיע לגמרי: ארבע אמותיו של אדם קונות לו מציאה, גם בלי מגע ישיר, ובחנתם איך בדיוק נופלים על חפץ כדי לגלות כוונה אמיתית.\n\nמשם עברתם לשאלה עקרונית גדולה: "אין שליח לדבר עבירה" — אם שולחים מישהו לעשות עברה, מי אחראי? הגעתם לשני הסברים שונים לכלל הזה, ולהבדל מעשי מפתיע בין מעמדה של אישה למעמדו של עבד במקרה ספציפי אחד — וכמעט נדמה היה שיש כאן מחלוקת גדולה, עד שהתברר שבאמת דיברו על שני דברים שונים.', chapter:'shnayim_ochazin'},
    {id:'story_sa6', title:'חצר המשתמרת, רבן גמליאל באונייה, ועבד ושפחה', range:'דף י״א ע״א – י״ב ע״ב', sugyas: sugyaRangePfx('sa_sugya',44,56),
      text:'משנה חדשה הביאה צבי שבור וגוזלות קטנים: מתי השדה שלכם קונה עבורכם חיה שבורחת לתוכה? נדרשתם לחידוש מהעומר שנשכח בשדה, ואז לסיפור אמיתי ומרתק: רבן גמליאל באונייה, שאתגר את כל כלל הנוכחות שלמדתם — מה קורה כששום בעלים לא נמצא בקרבת מקום בכלל? שלוש תשובות אפשריות נבחנו, עד שרב אשי קבע הבחנה יסודית: חוב דורש נוכחות ממש, אבל זכות לא.\n\nעם משנה חדשה על מציאה שנמצאת בבית, המשיכה הגמרא לבדוק אם יש לילד קטן יכולת לזכות בעצמו, ודרך מקרי מציאת עבד עברי, שפחה עברייה, ואישה מגורשת בספק — כל מקרה חושף זווית אחרת של אותה שאלה: מתי מישהו נחשב עצמאי מספיק כדי לזכות בממצא בעצמו?', chapter:'shnayim_ochazin'},
    {id:'story_sa7', title:'שטרי חוב, שטר שאבד, ומחלוקת רבי אלעזר ורבי יוחנן', range:'דף י״ב ע״ב – י״ד ע״א', sugyas: sugyaRangePfx('sa_sugya',57,65),
      text:'משנה חדשה פתחה נושא שלם: שטרי חוב שנמצאים — האם מחזירים אותם לבעלים, או חוששים שמא כבר נפרעו? למדתם למה דווקא שטר שאבד נחשד בתאריך מוקדם, ושתי תשובות שונות (רב אסי ואביי) לאותו קושי, עד לשאלה פתוחה על ערכו הממשי של נייר חסר ערך.\n\nמחלוקת גדולה בין רבי אלעזר לרבי יוחנן על היקף הדין הזה הובילה לברייתא שמכריעה חלקית, ולדיון עדין האם יש כאן טעם אחד משותף או שתי הפרכות נפרדות על שיטת שמואל — דיון שממשיך ישירות לסוגיית טעות סופר, ששואלת מה קורה כששטר נכתב בטעות בין הלוואה למכירה.', chapter:'shnayim_ochazin'},
    {id:'story_sa8', title:'שדה גזולה, שבח, ואפותיקי', range:'דף י״ד ע״א – ט״ו ע״א', sugyas: sugyaRangePfx('sa_sugya',66,79),
      text:'נושא חדש וגדול: שדה גזולה שנמכרה לקונה תמים — מי זכאי לכסף, ומי להשבחה שהקונה הוסיף? ראובן, שמעון ובעל החוב נאבקים על זכות ההתדיינות, ורבא שואל קושיה חדה ממשנת גיטין שמחדדת מי בדיוק נחשב "בעל חוב" ומי "גזלן". למדתם על חזקת שלוש שנים בשדה, ועל השבח שהקונה תם-לב זכאי לו.\n\nדרך סיפור שני שותפים (רב יוסף ואביי) וכמה ניסוחים חלופיים, הגעתם למושג "אפותיקי" — קרקע שמיועדת במפורש כבטוחה בלעדית לנושה — שמלווה אתכם עד סוף דף ט״ו, כולל שני ניסיונות יישוב שנקטעו בדיוק באמצע.', chapter:'shnayim_ochazin'},
    {id:'story_sa9', title:'הכיר בה שאינה שלו, והעובדא בפומבדיתא', range:'דף ט״ו ע״ב – ט״ז ע״א', sugyas: sugyaRangePfx('sa_sugya',80,91),
      text:'המשכתם לחקור את דיני הקרקע הגזולה: מה הדין כשהקונה *ידע בוודאות* שהשדה גזולה? התברר שגם אז יש מקרים שבהם מותר לו לעבד את השדה, ופסיקת רבא הלכה למעשה הכריעה בדיוק איך. מקרה מקביל — מקדש את אחותו באותם תנאים — חיזק שמדובר בעיקרון רחב, לא במקרה בודד.\n\nסדרת תרחישים בחנה מתי רכישה חוזרת של אותה קרקע מבעלים הראשונים מעמידה מחדש את המכר הראשון, עד לעובדה אמיתית מפומבדיתא — אירוע היסטורי קונקרטי שהגמרא מספרת, ומסתיים ב"משום כבוד אביו" — נימוק אנושי ומרגש לפסיקה הלכתית.', chapter:'shnayim_ochazin'},
    {id:'story_sa10', title:'שטר הקנאה, חזקת כפרן, ושבתאי בריה דרבי מרינוס', range:'דף ט״ז ע״ב – י״ז ע״ב', sugyas: sugyaRangePfx('sa_sugya',92,108),
      text:'דיון חדש נפתח על מכירת שדה עתידית, עם הוכחה מדיני קידושין ("והאלהים") שגם מקרה כזה נכלל בכלל הרחב. שמואל ורב נחמן דנים בשטר הקנאה שנמצא, ורבא מציע הסבר חדש: "איהו הוא דאפסיד אנפשיה" — מי שאיבד שטר הפסיד לעצמו, ולכן לא תמיד מחזירים לו.\n\nמכאן עברתם למושג "חזקת כפרן" — חשד שמישהו יכחיש חוב — דרך סיפור אמיתי ומוכר, שבתאי בריה דרבי מרינוס, שמרחיב את החזקה הזו גם לשבועה, ודרך דיוקים עדינים ("זמנו בו ביום", "מאי שנא") שמבררים בדיוק מתי שטר שנמצא עדיין אמין. הפרק גם נגע ב"חספא ומרגניתא" — החרס והפנינה — דימוי יפה להבדל בין ניירות חסרי ערך לשטרות אמיתיים, ובשאלת כתובת ארוסה שהתאלמנה.', chapter:'shnayim_ochazin'},
    {id:'story_sa11', title:'מסמכים שנמצאו ברחוב: גיטין, שחרור, וצוואות', range:'דף י״ח ע״א – כ׳ ע״א', sugyas: sugyaRangePfx('sa_sugya',109,121),
      text:'אביי מגלה את הפתרון המלא לשאלת היסוד (לאחר ארבע הצעות ודחיות), ונפתח נושא רחב וחדש: מה דינם של כל סוגי המסמכים שנמצאים ברחוב — גיטין, שטרי שחרור של עבדים, צוואות ומתנות? דרך סיפורו האישי המרגש של רבה בר בר חנה (שאיבד גט), בחנתם בכל מקרה מחדש: האם המסמך הזה מגן על מישהו (ולכן מחזירים), או עלול לפגוע (ולכן חוששים)?\n\nרב הונא ורבה נחלקים עדינות בלשון המשנה, ורבי זירא מעלה קושיה דומה. דיון מיוחד נסב סביב ההבדל בין מצב שבו הכותב עצמו חי ("בריא") לבין שכיב מרע (חולה על ערש דווי), ומסתיים בשאלת שובר כתובה ומחילה אחרי מכירה.', chapter:'shnayim_ochazin'},
    {id:'story_sa12', title:'משנה אחרונה, וסיום הפרק: סימפון וחפיסה ודלוסקמא', range:'דף כ׳ ע״א – כ״א ע״א', sugyas: sugyaRangePfx('sa_sugya',122,131),
      text:'משנה חדשה וסיומית מביאה רשימה נוספת של מסמכים בטוחים — איגרות שום, מזון, חליצה ומיאון — ודרך קושיית רב עמרם (ורגע אנושי מרגש) ודיוקי לשון מדויקים ("חפיסה" מול "דלוסקמא", תכריך מול אגודה), הגעתם למנגנון ההכרזה על מציאות — ולמה דווקא שלושה אנשים, באנלוגיה למטבעות.\n\nרבן שמעון בן גמליאל מדייק משני הצדדים (לווה ומלווה), ולבסוף — "סימפון", מסמך שמגלה שההלוואה כבר שולמה, שמלווה אתכם עד ארבע קושיות אחרונות, שלוש נפתרות באותו אופן ואחת אחרת. **וכאן, בדף כ״א ע״א, מסתיים כל הפרק הראשון של המסכת, "שנים אוחזין"** — אותה משנה פשוטה על טלית שתי אוחזים בה, שהובילה אתכם דרך 131 סוגיות, מריבוי עקרונות של קניין ומציאה, ועד כאן.', chapter:'shnayim_ochazin'}
  ];
  function renderStoryList(){
    var list = document.getElementById('storyList');
    list.innerHTML = '';
    STORY_CHAPTERS.filter(function(ch){ return ch.chapter === activeChapterId; }).forEach(function(ch){
      var unlocked = adminOpenAll() || ch.sugyas.every(function(id){ return progress[id] && progress[id].mastered; });
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      if(!unlocked) el.setAttribute('disabled','disabled');
      el.innerHTML = '<div class="icon">'+(unlocked ? '📖' : '🔒')+'</div><div class="meta"><b>'+ch.title+'</b><span>'+ch.range+' · '+(unlocked ? 'פתוח לקריאה' : 'ייפתח אחרי שתסיימו את הסוגיות האלה')+'</span></div>';
      if(unlocked){ el.addEventListener('click', function(){ openStoryDetail(ch); }); }
      list.appendChild(el);
    });
  }
  function openStoryDetail(ch){
    document.getElementById('storyDetailRange').textContent = ch.range;
    document.getElementById('storyDetailTitle').textContent = ch.title;
    document.getElementById('storyDetailText').textContent = ch.text;
    show('story-detail');
  }
  document.getElementById('btnOpenStories').addEventListener('click', function(){ renderStoryList(); show('stories'); });
  document.getElementById('btnStoriesBack').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnStoryDetailBack').addEventListener('click', function(){ renderStoryList(); show('stories'); });

  // ---------- visual overview map (whole-perek journey at a glance) ----------
  function renderOverview(){
    var container = document.getElementById('overviewPath');
    container.innerHTML = '';
    document.getElementById('overviewChapterTitle').textContent = 'כל המסע שלכם ב' + chapterFull(activeChapter());
    STORY_CHAPTERS.filter(function(ch){ return ch.chapter === activeChapterId; }).forEach(function(ch, idx){
      var doneCount = ch.sugyas.filter(function(id){ return progress[id] && progress[id].mastered; }).length;
      var total = ch.sugyas.length;
      var allDone = doneCount === total;
      var anyDone = doneCount > 0;
      var node = document.createElement('div');
      node.className = 'overview-node' + (allDone ? ' done' : '') + (allDone ? ' clickable' : '');
      var dotClass = allDone ? 'done' : (anyDone ? 'current' : '');
      var icon = allDone ? '✅' : (anyDone ? '📖' : '🔒');
      node.innerHTML =
        '<div class="overview-dot ' + dotClass + '">' + icon + '</div>' +
        '<div class="overview-content">' +
          '<b>' + (idx+1) + '. ' + ch.title + '</b>' +
          '<span>' + ch.range + ' · ' + doneCount + '/' + total + ' סוגיות</span>' +
          '<div class="overview-bar"><div class="overview-bar-fill" style="width:' + Math.round(100*doneCount/total) + '%"></div></div>' +
        '</div>';
      if(allDone){ node.addEventListener('click', function(){ openStoryDetail(ch); }); }
      container.appendChild(node);
    });
  }
  document.getElementById('btnOpenOverview').addEventListener('click', function(){ renderOverview(); show('overview'); });
  document.getElementById('btnOverviewBack').addEventListener('click', function(){ show('home'); });

  // ---------- profiles UI ----------
  function renderProfileList(){
    document.getElementById('profileRemember').checked = rememberedProfile() === ACTIVE_PROFILE_ID;
    document.getElementById('profileNumber').textContent = 'מספר השחקן/נית שלך: #'+activeProfile().number;
    var list = document.getElementById('profileList');
    list.innerHTML = '';
    profilesData.list.forEach(function(p){
      var active = p.id === ACTIVE_PROFILE_ID;
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      var icon = document.createElement('div'); icon.className = 'icon'; icon.textContent = profileAvatar(p);
      var details = document.createElement('div'); details.className = 'meta';
      var name = document.createElement('b'); name.textContent = p.name;
      var status = document.createElement('span'); status.textContent = active ? 'פרופיל פעיל כרגע' : 'לחצו כדי לעבור אליו';
      details.append(name, status);
      el.append(icon, details);
      if(active){ el.setAttribute('disabled','disabled'); }
      else{ el.addEventListener('click', function(){ switchProfile(p.id); }); }
      list.appendChild(el);
    });
  }
  document.getElementById('btnProfile').addEventListener('click', function(){ renderProfileList(); show('profiles'); });
  document.getElementById('profileRemember').addEventListener('change',function(){
    rememberProfile(this.checked ? ACTIVE_PROFILE_ID : null);
  });
  document.getElementById('btnProfilesClose').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnAddProfile').addEventListener('click', function(){
    var name = document.getElementById('newProfileName').value.trim();
    if(!name) return;
    addProfile(name);
  });
  document.getElementById('btnWelcomeEnter').addEventListener('click', function(){
    var pinEl = document.getElementById('welcomePinInput');
    var pin = pinEl ? pinEl.value.trim() : '';
    var name = document.getElementById('welcomeNameInput').value;
    if(normalizeProfileName(name) === 'מנהל' && pin){
      // manager profile: the code field here is the admin code, not a cloud-sync PIN
      if(pin !== ADMIN_SKIP_CODE){ setWelcomeMsg('קוד מנהל שגוי'); return; }
      try{ sessionStorage.setItem('gemaraManagerCodeOk','1'); }catch(e){}
      handleWelcomeSubmit(name);
      if(normalizeProfileName(activeProfile().name) === 'מנהל'){ setAdminProfile(true); refreshAdminOpenButton(); renderMap(); }
      return;
    }
    if(pin){ cloudSignInOrRegister(name, pin, document.getElementById('welcomeRemember').checked); return; }
    handleWelcomeSubmit(name);
  });

  // ---------- sages gallery ("מי זה בכלל?") ----------
  var SAGES = [
    {id:'rava', icon:'📘', name:'רבא', era:'אמורא בבלי, ראש ישיבת מחוזא',
      background:'רבא היה מגדולי האמוראים בבבל, עמד בראש ישיבת מחוזא, ולמד אצל רב נחמן ורב יוסף. הוא ואביי התווכחו זה עם זה כל כך הרבה שהוויכוחים ביניהם מכונים בתלמוד "הוויות דאביי ורבא" — ובדרך כלל, כשהם חלוקים, ההלכה נפסקת כרבא.',
      moments:[
        {sugya:'סוגיה א׳', text:'הציע את התשובה הראשונה לשאלה שפותחת את כל הפרק — למה המשנה צריכה גם בהמה וגם כלים.'},
        {sugya:'סוגיה ט׳', text:'בסיפור התכשיטים האבודים, שאל את רב נחמן שאלה ולא קיבל תשובה — ופתר אותה בעצמו.'},
        {sugya:'סוגיה כ״ו', text:'פתר סתירה פנימית במשנה בעזרת דימוי יפה: שני צרורות נפרדים מול צרור משותף.'},
        {sugya:'סוגיה ס״א', text:'חידש גישה חדשה לגמרי להסברת מושג "שליחות יד", מתוך דין השואל.'},
        {sugya:'סוגיה ס״ז', text:'פתר מקרה אמיתי (כסף אצל אם) בעזרת פתרון של שתי שבועות יחד.'},
        {sugya:'סוגיה ע״ח', text:'פסיקתו הסופית חתמה את כל פרשת שליחות יד הארוכה: הלכה כבית הלל.'}
      ],
      rulings:'ההלכה נפסקת כמותו באופן מפורש לפחות בסוגיה ע״ח, בסוף כל פרשת שליחות יד.'},
    {id:'abaye', icon:'📙', name:'אביי', era:'אמורא בבלי, ראש ישיבת פומבדיתא',
      background:'אביי התייתם בילדותו וגדל אצל דודו רבה. הוא עמד בראש ישיבת פומבדיתא, ולמד ודן כל הזמן עם רבא — בן גילו וחברו-יריבו. בדרך כלל, כשהם חלוקים, ההלכה נפסקת כרבא (חוץ משישה מקרים מיוחדים שיש להם סימן זיכרון משלהם).',
      moments:[
        {sugya:'סוגיה י״ט', text:'חלק על רבא במקרה של בהמה שהתרשלו בה ומתה מוות טבעי באגם — וטען ש"אוויר האגם" הוא שהרג אותה.'},
        {sugya:'סוגיה ט״ז', text:'הסביר לעומק את שיטת רב בעניין שומר שמסר לשומר — גם הורדה ברמת השמירה עדיין פוטרת.'},
        {sugya:'סוגיה כ״ח', text:'אתגר את רבא בעזרת שיטתו המחמירה של רבי עקיבא.'},
        {sugya:'סוגיה נ״ה', text:'ניתח לעומק דין שאריות שמן — אך רב פפא הפך אחר כך את כל הניתוח שלו.'}
      ],
      rulings:'בפרק שלנו הוא בדרך כלל זה שחולק על רבא — וההלכה כמעט תמיד נוטה לצד השני.'},
    {id:'ravnachman', icon:'⚖️', name:'רב נחמן', era:'אמורא בבלי, דיין בנהרדעא ובמחוזא',
      background:'רב נחמן היה דיין מוביל בבבל, ופסיקותיו בדיני ממונות נחשבות לסמכותיות במיוחד. היה נשוי ליַלתא, בתו של ראש הגולה.',
      moments:[
        {sugya:'סוגיה ט׳', text:'פסק נגד שומר שהתרשל בתכשיטים מופקדים — ואז, כשהם נמצאו, הפך את פסיקתו בעצמו.'},
        {sugya:'סוגיה ל״ד', text:'הציע סיבה טכנית (חשש תרומה ומעשר) לכך שאסור לשומר לגעת בפירות מופקדים.'},
        {sugya:'סוגיה מ״א', text:'נחלק עם שמואל על מי בדיוק מנהל את נכסי השבוי.'}
      ],
      rulings:'פסיקותיו בדיני ממונות, כמו הסוגיה הזאת, נחשבות לסמכותיות במיוחד בכל התלמוד.'},
    {id:'ravhuna', icon:'🕊️', name:'רב הונא', era:'אמורא בבלי, ראש ישיבת סורא',
      background:'רב הונא עמד בראש ישיבת סורא במשך עשרות שנים, תלמידו המובהק של רב, ונודע בענוותנותו ובנדיבותו הרבה בצדקה.',
      moments:[
        {sugya:'סוגיה ו׳', text:'פסק שגם שומר שהציע לשלם במקום להישבע עדיין צריך שבועה נפרדת, מחשש שמא חמד את החפץ.'},
        {sugya:'סוגיה מ״ח', text:'קבע שלוש הלכות יסוד על ניהול נכסי קטן ונכסי שבוי.'},
        {sugya:'סוגיה ע׳', text:'נחלק עם רב נחמן על אחריות לתאונות בכסף שהשתמשו בו ברשות.'}
      ],
      rulings:'פסיקתו (סוגיה ו׳) נשארה הבסיס לכל הדיון שבא אחריה על שבועת שומרים.'},
    {id:'rybyochanan', icon:'🏛️', name:'רבי יוחנן', era:'אמורא בארץ ישראל, ראש ישיבת טבריה',
      background:'רבי יוחנן עמד בראש ישיבת טבריה, ונחשב לאחד מגדולי האמוראים בארץ ישראל. היו לו תלמידים רבים — וכפי שתראו, לפעמים אפילו הם חלקו עליו, בכבוד רב.',
      moments:[
        {sugya:'סוגיה ב׳', text:'חידש שגם הצהרת "הריני משלם" בלבד יכולה להיחשב כתשלום בפועל.'},
        {sugya:'סוגיה ט״ז', text:'סבר ששומר שמסר פיקדון לשומר אחר חייב אפילו על תאונות — "לא רציתי שהפיקדון שלי יהיה ביד אחר".'},
        {sugya:'סוגיה ל״ט', text:'ההלכה נפסקה כמותו במחלוקת רבן שמעון בן גמליאל וחכמים על פירות מתקלקלים.'},
        {sugya:'סוגיה נ״ז', text:'אמר הערה מצחיקה ומפורסמת: מי שיצליח להסביר את המשנה הזאת לפי תנא אחד בלבד — הוא ילווה אותו לבית המרחץ!'},
        {sugya:'סוגיה ס׳', text:'חלק בכבוד רב על רבו שלו-עצמו, רבי יוסי בן נהוראי, בעניין שליחות יד.'}
      ],
      rulings:'ההלכה נפסקת כמותו בסוגיה ל״ט, ודעתו היא שהולידה את כל מושג "שליחות יד" (סוגיה נ״ח ואילך).'},
    {id:'ravashi', icon:'📜', name:'רב אשי', era:'אמורא בבלי, ראש ישיבת סורא',
      background:'רב אשי עמד בראש ישיבת סורא במשך כשישים שנה, ולפי המסורת הוא — יחד עם רבינא — זה שערך וסיכם את התלמוד הבבלי כפי שאנחנו מכירים אותו היום: "רב אשי ורבינא סוף הוראה".',
      moments:[
        {sugya:'סוגיה ח׳', text:'הציע פתרון מפתיע: לפעמים שני הצדדים נשבעים גם יחד.'},
        {sugya:'סוגיה ל״א', text:'פתר קושיה על שומרי צאן, כשהבהמות נכנסו לעדר בלי ידיעתו של הרועה.'},
        {sugya:'סוגיה ע״ח', text:'הביא הבהרה חשובה שסייעה לחתום את כל פרשת שליחות יד.'},
        {sugya:'סוגיה פ״א', text:'שאל את השאלה האחרונה והסופית של כל הפרק — ונשארה בתיקו, ממש עד היום.'}
      ],
      rulings:'בתור עורך הגמרא, השאלה הפתוחה שלו (סוגיה פ״א) היא ממש המילים האחרונות של כל הפרק.'},
    {id:'shmuel', icon:'🌙', name:'שמואל', era:'אמורא בבלי, ראש ישיבת נהרדעא, רופא ואסטרונום',
      background:'שמואל עמד בראש ישיבת נהרדעא, היה גם רופא מומחה ובעל ידע מדעי-אסטרונומי רחב. הוא ידוע בעיקר בשל הכלל המפורסם שקבע בענייני ממון בין יהודים לשלטון: "דינא דמלכותא דינא" (חוק המדינה הוא חוק מחייב).',
      moments:[
        {sugya:'סוגיה מ״א', text:'נחלק עם רב נחמן על ניהול נכסי שבוי.'},
        {sugya:'סוגיה ס״ד', text:'קבע שכסף בטוח רק כשהוא קבור ממש באדמה.'},
        {sugya:'סוגיה פ׳', text:'חידש שכוונה בלבד להרים חבית יין כבר יוצרת חיוב, גם בלי הרמה ממשית.'}
      ],
      rulings:'פסיקתו על כסף קבור (סוגיה ס״ד) פתחה את כל הדיון על "מרוץ החימוש" בין גנבים למחביאים.'},
    {id:'rakiva', icon:'💧', name:'רבי עקיבא', era:'תנא, מגדולי חכמי המשנה',
      background:'רבי עקיבא התחיל ללמוד תורה בגיל מבוגר יחסית — לפי מסורת ידועה, בעקבות התבוננות בטיפות מים שחוררו אבן קשה, והבין שגם הוא יכול "לחדור" לתורה בהתמדה. הוא הפך לאחד מגדולי חכמי המשנה, ותלמידיו הם שהעבירו הלאה את רוב המשנה שאנחנו לומדים ממנה היום. לפי המסורת, נהרג על ידי הרומאים על כך שלימד תורה בפרהסיה.',
      moments:[
        {sugya:'סוגיות כ״ח–ל׳', text:'שיטתו המחמירה (לשלם לכל אחד מחמישה תובעים) שימשה הוכחה שאפשר להוציא ממון מספק — אך במקום אחר הוא עצמו הודה שלא מוציאים.'},
        {sugya:'סוגיה נ״ז', text:'אחת ההצעות התאימה חלק מהמשנה על החבית שנשברה דווקא לשיטתו.'},
        {sugya:'סוגיה ע״ז', text:'ההלכה נפסקה כמותו (עם יוצא מן הכלל של עדים) — ותלמידו אתגר אותו בכבוד רב בעזרת מסורת סותרת.'}
      ],
      rulings:'ההלכה נפסקת כמותו בסוגיה ע״ז, לגבי קביעת מחיר בשליחות יד.'},
    {id:'ryitzchak', icon:'📏', name:'רבי יצחק', era:'אמורא, מגדולי חכמי ארץ ישראל ובבל',
      background:'רבי יצחק נודע בתשובות תמציתיות וממוקדות לשאלות מדידה הלכתיות מדויקות.',
      moments:[
        {sugya:'אלו מציאות, סוגיה א׳', text:'הוא קבע את המידה המדויקת: קב פירות בתוך ארבע אמות נחשב "מפוזר" ומותר לקחת.'}
      ],
      rulings:'קביעתו ("קב בארבע אמות") היא נקודת המוצא לכל הדיון בסוגיה הראשונה של פרק אלו מציאות.'},
    {id:'rukva', icon:'🌾', name:'רב עוקבא בר חמא', era:'אמורא בבלי',
      background:'רב עוקבא בר חמא ידוע בעיקר מהסברו המדויק על מידת "קב בארבע אמות" — חידוש שמבוסס על מושג "טרחה" (מאמץ), לא על מושג "חשיבות" או ערך.',
      moments:[
        {sugya:'אלו מציאות, סוגיה א׳', text:'הוא יישב קושיה חזקה על רבי יצחק, בהסבירו שהמידה נקבעת לפי כמה מאמץ לוקח לאסוף את הפירות מחדש — לא לפי איך הם הגיעו לשם.'}
      ],
      rulings:'הסברו (מאמץ, לא ערך) מתקבל כהנחת היסוד לכל השאלות שבאות אחריו בסוגיה.'},
    {id:'ryirmeya', icon:'❓', name:'רבי ירמיה', era:'אמורא, נודע בשאלותיו החדות',
      background:'רבי ירמיה נודע בשאלותיו החדות והמדויקות, שבדקו כל פרט קטן בהיגיון ההלכתי — בדיוק כמו בסוגיה הזאת.',
      moments:[
        {sugya:'אלו מציאות, סוגיה א׳', text:'הוא שאל שרשרת שלמה של שאלות גבוליות (חצי קב? שומשום? תמרים?) שבודקות אם מה שקובע זה מאמץ או ערך — וכולן נשארו בתיקו.'}
      ],
      rulings:'אף אחת מהשאלות שלו כאן לא נפסקה — הן נשארות דוגמה קלאסית לתיקו אמיתי בגמרא.'}
  ];
  function renderSageList(){
    var list = document.getElementById('sageList');
    list.innerHTML = '';
    SAGES.forEach(function(s){
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      el.innerHTML = '<div class="icon">'+s.icon+'</div><div class="meta"><b>'+s.name+'</b><span>'+s.era+' · מופיע לפחות ב-'+s.moments.length+' סוגיות'+'</span></div>';
      el.addEventListener('click', function(){ openSageDetail(s); });
      list.appendChild(el);
    });
  }
  function openSageDetail(s){
    document.getElementById('sageDetailEra').textContent = s.era;
    document.getElementById('sageDetailName').textContent = s.name;
    var body = document.getElementById('sageDetailBody');
    body.innerHTML = '';
    function row(title, text){
      var d = document.createElement('div');
      d.className = 'dict-item';
      d.innerHTML = '<b>'+title+'</b><span>'+text+'</span>';
      body.appendChild(d);
    }
    row('מי הוא היה', s.background);
    s.moments.forEach(function(m){ row(m.sugya, m.text); });
    row('איפה ההלכה נפסקת כמותו בפרק שלנו', s.rulings);
    row('כמה פעמים', 'מופיע לפחות ב-'+s.moments.length+' מהרגעים שסיפרנו כאן — וסביר שבעוד הרבה מקומות נוספים בפרק שלא פירטנו.');
    show('sage-detail');
  }
  document.getElementById('btnOpenSages').addEventListener('click', function(){ renderSageList(); show('sages'); });
  document.getElementById('btnSagesBack').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnSageDetailBack').addEventListener('click', function(){ renderSageList(); show('sages'); });

  // ---------- story reels ("comic strip" retelling of the most vivid moments) ----------
  var STORY_REELS = [
    {id:'reel1', title:'סיפור התכשיטים האבודים', sugyaGate:'sugya9', panels:[
      {emoji:'💍', caption:'מישהו הפקיד תכשיטים יקרים אצל שומר...'},
      {emoji:'😱', caption:'והם נעלמו! השומר התרשל, ורב נחמן פסק: הוא ישלם.'},
      {emoji:'🏠', caption:'רב נחמן אפילו תפס לו את הבית כדי לכסות את החוב!'},
      {emoji:'✨', caption:'אבל פתאום... התכשיטים נמצאו! והם אפילו עלו בערכם.'},
      {emoji:'↩️', caption:'רב נחמן הפך את הפסיקה שלו בעצמו. ורבא, שלמד שם איתו באותו רגע, שאל שאלה חכמה על כל הסיפור.'}
    ]},
    {id:'reel2', title:'פיל דרך חור של מחט', sugyaGate:'sugya42', panels:[
      {emoji:'🐘', caption:'בנהרדעא סיפרו על מישהו שהגזים מאוד בתירוץ שלו...'},
      {emoji:'🪡', caption:'רב ששת ענה לו בתשובה סרקסטית מפורסמת: "קל יותר להעביר פיל דרך חור של מחט!"'},
      {emoji:'😂', caption:'כלומר: זה פשוט בלתי אפשרי. התירוץ לא הגיוני בעליל.'},
      {emoji:'📜', caption:'עד היום, הביטוי הזה משמש לתאר משהו שאין לו שום סיכוי לקרות.'}
    ]},
    {id:'reel3', title:'המסע להר צור', sugyaGate:'sugya78', panels:[
      {emoji:'❓', caption:'רבי זירא רצה לוודא הלכה אחת — ולא היה בטוח בה מספיק.'},
      {emoji:'🥾', caption:'הוא שלח חבר במסע ארוך, במיוחד, עד הר צור...'},
      {emoji:'🧓', caption:'...רק כדי לשאול שם את רבי יעקב בר אידי אישית!'},
      {emoji:'✅', caption:'וכך, בזכות המסע הזה, רבא פסק סופית: הלכה כבית הלל.'}
    ]},
    {id:'reel4', title:'סיפור הגננים והסבתא', sugyaGate:'sugya17', panels:[
      {emoji:'🌱', caption:'רב חסדא שמע על גננים ששכרו פרה מאותה סבתא זקנה, שוב ושוב.'},
      {emoji:'🐄', caption:'מישהו חשב שזה מוכיח כלל חדש על שומר שמסר לשומר...'},
      {emoji:'🤔', caption:'אבל רב חסדא הבהיר: זה לא קשור בכלל! הם תמיד חזרו לאותה סבתא, לא העבירו לשומר חדש.'},
      {emoji:'📖', caption:'ואז הגמרא עצמה מצטטת מילה במילה משנה שלמדתם כבר — ממש בתוך הסיפור!'}
    ]},
    {id:'reel5', title:'הסבתא ושלוש הנכדות — ספק כפול', sugyaGate:'sugya49', panels:[
      {emoji:'👵', caption:'סבתא ושתיים מבנותיה נלקחו בשבי. בת שלישית כבר מתה, והשאירה נכד קטן.'},
      {emoji:'❓', caption:'אביי לא יודע: האם הסבתא עדיין בחיים? והאם הבת השבויה עדיין בחיים?'},
      {emoji:'⚖️', caption:'שני ספקות בבת אחת! כל צעד שינקוט עלול לשבור אחד משני כללים שלמדתם הרגע.'},
      {emoji:'💡', caption:'הפתרון: לחלק את הרכוש לחלק ודאי וחלק מסופק — ורבא ממשיך לדייק את זה עוד כשמגיעות חדשות.'}
    ]},
    {id:'reel6', title:'האח ממרחקים', sugyaGate:'sugya50', panels:[
      {emoji:'🚶', caption:'מישהו שחזר מארץ רחוקה (בי חוזאי) טוען: "אני אח שלכם! מגיע לי חלק בירושה."'},
      {emoji:'🧔', caption:'רב חסדא פוסק שהספק סביר — בדיוק כמו יוסף ואחיו, שלא זיהו אותו אחרי שגדל זקן.'},
      {emoji:'🙅', caption:'אבל אז רב חסדא הופך את כל הכיוון: מעכשיו, מי שמכחיש צריך להוכיח, לא הטוען!'},
      {emoji:'📜', caption:'למה? כדי שעדים לא יפחדו להעיד נגד טוען חזק ומאיים. וכך זה גם קרה: העדים אישרו את טענתו.'}
    ]},
    {id:'reel7', title:'עצות על כסף וברכה', sugyaGate:'sugya63', panels:[
      {emoji:'💰', caption:'רבי יצחק נתן עצה פיננסית אמיתית: תמיד תשאירו קצת כסף זמין ביד.'},
      {emoji:'🧩', caption:'וגם: לחלק את הכסף לשלושה — קרקע, עסק, ומזומן. פיזור סיכונים!'},
      {emoji:'👁️', caption:'ולבסוף חידוש מפתיע: ברכה שורה רק על מה שמוסתר מהעין — לא על מה שסופרים וממדדים בגלוי.'},
      {emoji:'🙏', caption:'ולכן: תפילה אחרי שכבר מדדת את היבול נחשבת "תפילת שווא", כי כבר מאוחר מדי.'}
    ]},
    {id:'reel8', title:'מרוץ החימוש בין גנבים למחביאים', sugyaGate:'sugya64', panels:[
      {emoji:'🪙', caption:'שמואל: כסף בטוח רק קבור ממש באדמה!'},
      {emoji:'🔨', caption:'אבל גנבים הגיבו: מוטות ברזל לדקור באדמה ולמצוא מקומות חפורים.'},
      {emoji:'🧱', caption:'אז אנשים החביאו בתוך קירות וגגות. וגנבים למדו לשבור תקרות ולדפוק על קירות, מקשיבים לחלל.'},
      {emoji:'🏃', caption:'מרוץ בלתי נגמר בין הסתרה לגילוי — ממש כמו טכנולוגיית אבטחה מול פריצות, היום.'}
    ]},
    {id:'reel9', title:'ההבטחה לבית המרחץ', sugyaGate:'sugya57', panels:[
      {emoji:'🛢️', caption:'משנה אחת מתארת חבית שנשברה אצל שומר — ובה שני דינים שונים.'},
      {emoji:'🧩', caption:'חכמים ניסו, כל אחד בדרכו, להראות ששני הדינים שייכים לתנא אחד בלבד.'},
      {emoji:'😏', caption:'רבי יוחנן דחה כל ניסיון — והבטיח בצחוק: "מי שיצליח, אני אלווה אותו לבית המרחץ!"'},
      {emoji:'🤷', caption:'אף אחד לא הצליח. הגמרא בכנות משאירה את זה פתוח — גם ענקי תורה לא תמיד פותרים הכול.'}
    ]},
    {id:'reel10', title:'השור בלי השיניים', sugyaGate:'sugya68', panels:[
      {emoji:'🐂', caption:'מנהל נכסים של יתומים קנה להם שור — אבל לשור לא היו שיניים, והוא גווע מרעב.'},
      {emoji:'👨‍🌾', caption:'מי אשם? קודם חושדים ברועה שהיה אמור לשים לב.'},
      {emoji:'🔍', caption:'אבל מתברר: ליתומים בכלל לא היה שום הפסד! המוכר כבר החזיר להם כסף על העסקה הגרועה.'},
      {emoji:'⚖️', caption:'אז האשמה עוברת למוכר עצמו — סוחר בהמות מקצועי שבטח כבר ידע שמשהו לא בסדר.'}
    ]},
    {id:'reel11', title:'גזלתי מאחד מכם — אבל ממי?', sugyaGate:'sugya23', panels:[
      {emoji:'😬', caption:'מישהו מודה: "גזלתי 100 דינרים מאחד משניכם — אבל אני לא זוכר ממי!"'},
      {emoji:'🤔', caption:'אין עדים, אין הוכחה — רק ההודאה שלו בעצמו, מרצונו החופשי.'},
      {emoji:'💰', caption:'הפתרון: הוא משלם את מלוא הסכום לשניהם, כל אחד 100 דינרים!'},
      {emoji:'❤️', caption:'למה? כי הוא לא נתבע על ידי אף אחד — הוא רק רוצה "לצאת ידי שמיים", ועל זה משלמים במלואו, לא בפשרה.'}
    ]},
    {id:'reel12', title:'הבורח — שבוי או לא?', sugyaGate:'sugya46', panels:[
      {emoji:'🏃', caption:'מישהו ברח מהבית. אבל האם הוא "שבוי" (שצריך למנות לו מנהל נכסים), או סתם עזב מרצונו?'},
      {emoji:'💸', caption:'אם ברח מחובות — הוא עזב מרצונו, אין דחיפות מיוחדת.'},
      {emoji:'🗡️', caption:'אבל אם ברח כי האשימו אותו ברצח ("מרדין") — זו סכנת חיים אמיתית, ממש כמו שבוי!'},
      {emoji:'🔍', caption:'והפתעה לשוניות: "מרדין" היא בכלל לא מילה עברית — היא מילה פרסית עתיקה למילה "רצח"!'}
    ]},
    {id:'reel13', title:'בקתת הציד', sugyaGate:'sugya65', panels:[
      {emoji:'💰', caption:'מישהו הפקיד כסף, והשומר החביא אותו בבקתת ציד נטושה ביער.'},
      {emoji:'🔥', caption:'מקום מצוין נגד גנבים — אבל בקתות ציד נוטות לעלות באש מתבדורות ישנות.'},
      {emoji:'⚖️', caption:'אז השומר נזהר נגד סכנה אחת (גנבים), אבל בדיוק בגלל זה חשוף לסכנה אחרת (שריפה)!'},
      {emoji:'💡', caption:'הכלל "תחילתו בפשיעה וסופו באונס" חוזר שוב: ברגע שהתחיל ברשלנות, הוא אחראי גם אם הנזק הסופי היה תאונה.'}
    ]},
    {id:'em_reel1', title:'שרשרת השאלות שנשארו פתוחות', sugyaGate:'em_sugya1', panels:[
      {emoji:'🌾', caption:'רבי יצחק קבע: קב פירות מפוזר בתוך ארבע אמות — מותר לקחת, זה הפקר.'},
      {emoji:'🤔', caption:'רב עוקבא בר חמא הסביר למה: זה עניין של מאמץ. יותר מדי טרחה לאסוף מחדש — הבעלים מוותר.'},
      {emoji:'❓', caption:'ואז רבי ירמיה מתחיל לשאול: ומה עם חצי קב? קביים? שומשום? תמרים?'},
      {emoji:'❓❓❓', caption:'שאלה אחרי שאלה, גבול אחרי גבול...'},
      {emoji:'🤷', caption:'ולבסוף: תיקו! אף אחת מהשאלות לא נפתרת. לפעמים השאלה המדויקת חשובה יותר מהתשובה.'}
    ]},
    {id:'em_reel2', title:'שמעון בן שטח והפנינה (ירושלמי)', sugyaGate:'em_sugya19', panels:[
      {emoji:'🧵', caption:'רבי שמעון בן שטח, ראש הסנהדרין, התפרנס בעצמו מעבודה בפשתן — גם כשהיה הכי חשוב בדור.'},
      {emoji:'🐴', caption:'תלמידיו קנו לו חמור מסוחר נכרי, כדי להקל עליו — ומצאו פנינה יקרה תלויה על צווארו!'},
      {emoji:'❓', caption:'הם שמחו: "עכשיו לא תצטרך לעבוד יותר!" אבל הוא שאל רק דבר אחד: "וְיָדַע בָּהּ מָרָהּ?" (והאם בעליה ידע עליה?)'},
      {emoji:'↩️', caption:'כששמע שהמוכר לא ידע כלל על הפנינה, פסק מיד: "אֵיזַל חֲזַר" — לכו, תחזירו.'},
      {emoji:'✨', caption:'הלכה התירה לו להשאיר אבידת נכרי — אבל הוא רצה שיגידו עליו: "בָּרִיךְ אֱלָהֵהוֹן דִּיהוּדָאֵי", ברוך אלוקיהם של יהודים (ירושלמי בבא מציעא ב, ה).'}
    ]},
    {id:'em_reel3', title:'חיטי הזקנים ואוצר הדינרים (ירושלמי)', sugyaGate:'em_sugya19', panels:[
      {emoji:'🌾', caption:'זקני החכמים קנו ערימת חיטים מביתו של גנרל רומי.'},
      {emoji:'💰', caption:'כשבדקו בה, מצאו בתוכה צרור דינרים מוסתר!'},
      {emoji:'↩️', caption:'בלי לחשוב פעמיים, הם החזירו את כל הכסף לבית הגנרל.'},
      {emoji:'🙏', caption:'ואמרו, בדיוק כמו שמעון בן שטח: "בָּרִיךְ אֱלָהֵהוֹן דִּיהוּדָאֵי" — ברוך אלוקיהם של יהודים (ירושלמי בבא מציעא ב, ה).'}
    ]},
    {id:'em_reel4', title:'אבא הושעיא הכובס והשרשרת (ירושלמי)', sugyaGate:'em_sugya1', panels:[
      {emoji:'🧺', caption:'אבא הושעיא מכפר טוריא היה כובס פשוט, שעבד ליד בריכת מים.'},
      {emoji:'👑', caption:'המלכה באה לטבול שם — ובלי לשים לב, איבדה שרשרת יקרה (בינדילנין).'},
      {emoji:'🔍', caption:'אבא הושעיא מצא אותה, וכשהמלכה יצאה מן המים, החזיר לה אותה מיד.'},
      {emoji:'💎', caption:'היא הציעה לו: "קח אותה, אין היא חשובה בעיניי — יש לי עוד הרבה כאלה!" הוא סירב: "הַתּוֹרָה גָּזְרָה שֶׁנַּחְזוֹר" — התורה ציוותה שנחזיר.'},
      {emoji:'✨', caption:'ואז אמרה גם היא: "בָּרִיךְ אֱלָהֵהוֹן דִּיהוּדָאֵי" — ברוך אלוקיהם של יהודים (ירושלמי בבא מציעא ב, ה).'}
    ]},
    {id:'em_reel5', title:'רבי שמואל בר סוסרטאי וחודש ההמתנה (ירושלמי)', sugyaGate:'em_sugya1', panels:[
      {emoji:'👑', caption:'רבי שמואל בר סוסרטאי הגיע לרומא. המלכה איבדה שם שרשרת יקרה — והוא מצא אותה.'},
      {emoji:'📯', caption:'כרוז הוכרז בעיר: מי שיחזיר תוך 30 יום — יקבל פרס. אחרי 30 יום — יישא בעונש הכבד ביותר.'},
      {emoji:'🤔', caption:'במתכוון, הוא חיכה בדיוק 30 יום — ורק אז החזיר את השרשרת.'},
      {emoji:'❓', caption:'המלכה שאלה בתדהמה: "הלא שמעת את הכרוז?! למה סיכנת את עצמך?"'},
      {emoji:'🙏', caption:'ענה לה: "דְּלָא תֵימְרוֹן בְּגִין דַּחַלְתִּיךְ עָבְדִית, אֶלָּא בְגִין דַּחַלְתֵּיהּ דְּרַחֲמָנָא" — כדי שלא תאמרו שעשיתי מיראתכם, אלא מיראת שמים בלבד. והיא קראה: "בָּרִיךְ אֱלָהֵהוֹן דִּיהוּדָאֵי" (ירושלמי בבא מציעא ב, ה).'}
    ]}
  ];
  var currentReel = null, reelIdx = 0;
  function renderReelList(){
    var list = document.getElementById('reelList');
    list.innerHTML = '';
    STORY_REELS.forEach(function(r){
      var unlocked = !!(progress[r.sugyaGate] && progress[r.sugyaGate].mastered);
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      if(!unlocked) el.setAttribute('disabled','disabled');
      el.innerHTML = '<div class="icon">'+(unlocked ? '📽️' : '🔒')+'</div><div class="meta"><b>'+r.title+'</b><span>'+(unlocked ? r.panels.length+' פאנלים · פתוח' : 'ייפתח אחרי שתסיימו את הסוגיה המתאימה')+'</span></div>';
      if(unlocked){ el.addEventListener('click', function(){ openReel(r); }); }
      list.appendChild(el);
    });
  }
  function openReel(r){
    currentReel = r; reelIdx = 0;
    document.getElementById('reelDetailTitle').textContent = r.title;
    renderReelPanel();
    show('reel-detail');
  }
  function renderReelPanel(){
    var p = currentReel.panels[reelIdx];
    document.getElementById('reelPanelEmoji').textContent = p.emoji;
    document.getElementById('reelPanelCaption').textContent = p.caption;
    document.getElementById('reelPanelProgress').textContent = (reelIdx+1)+' / '+currentReel.panels.length;
    document.getElementById('btnReelPrev').hidden = reelIdx === 0;
    document.getElementById('btnReelNext').textContent = (reelIdx === currentReel.panels.length-1) ? 'סיימתי ✓' : 'הבא ←';
  }
  document.getElementById('btnReelPrev').addEventListener('click', function(){ if(reelIdx > 0){ reelIdx--; renderReelPanel(); } });
  document.getElementById('btnReelNext').addEventListener('click', function(){
    if(reelIdx < currentReel.panels.length-1){ reelIdx++; renderReelPanel(); }
    else { renderReelList(); show('reels'); }
  });
  document.getElementById('btnOpenReels').addEventListener('click', function(){ renderReelList(); show('reels'); });
  document.getElementById('btnReelsBack').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnReelDetailBack').addEventListener('click', function(){ renderReelList(); show('reels'); });

  // ---------- mystery cases ("who's right?" guess-then-reveal) ----------
  var MYSTERY_CASES = [
    {id:'myst1', sugyaGate:'sugya10', title:'מי יכול לבטל את ההחרמה?',
      setup:'מלווה תפס קרקע מהלווה כדי לכסות חוב. כעבור זמן, הלווה רוצה לבטל את זה ולקבל את הקרקע בחזרה.',
      sideA:{label:'חכמי נהרדעא', claim:'אפשר לבטל רק תוך 12 חודש מההחרמה — אחר כך זה סופי.'},
      sideB:{label:'אמימר', claim:'אפשר לבטל תמיד, גם אחרי הרבה שנים!'},
      correctSide:'B',
      reveal:'אמימר צדק! ההלכה נפסקה כמותו — אפשר לבטל תמיד, מבוסס על הפסוק "ועשית הישר והטוב".'},
    {id:'myst2', sugyaGate:'sugya18', title:'שומר שמסר לשומר אחר',
      setup:'שומר קיבל חפץ לשמירה, ומסר אותו לשומר אחר — אדם אחראי ומוכשר לא פחות ממנו. אחר כך קרתה תאונה בלתי נמנעת, לא קשורה לרשלנות.',
      sideA:{label:'רב', claim:'פטור! הוא מסר למישהו מוכשר באותה מידה, אז זה כאילו לא שינה כלום.'},
      sideB:{label:'רבי יוחנן', claim:'חייב! "לא רציתי שהפיקדון שלי יהיה ביד אחר" — הבעלים מעולם לא הסכים להעברה הזאת.'},
      correctSide:'B',
      reveal:'רבי יוחנן צדק (לפי המסקנה הסופית של רבא)! שומר שמסר לשומר אחר חייב תמיד, גם בלי רשלנות — כי הבעלים מעולם לא הסכים להעברה.'},
    {id:'myst3', sugyaGate:'sugya22', title:'חזרה למשנה הראשונה',
      setup:'שומר כבר הכריז "הריני משלם" (אני משלם), אבל לפני שבאמת שילם בפועל, הגנב נתפס. האם ההכרזה לבדה כבר מספיקה כדי לקבל את זכות תשלומי הכפל?',
      sideA:{label:'חכמים', claim:'לא — צריך תשלום ממשי, לא רק הכרזה.'},
      sideB:{label:'רבי יוסי', claim:'כן — גם הכרזה בלבד כבר קובעת את הזכות!'},
      correctSide:'B',
      reveal:'רבי יוסי צדק! שמואל פסק הלכה כמותו — ואפילו הורחב הדבר למשנה הראשונה של הפרק, בעזרת חידושו של רבי יוחנן מסוגיה ב׳ ("הריני משלם" = כאילו שולם).'},
    {id:'myst4', sugyaGate:'sugya58', title:'החבית שנשברה — מי צודק?',
      setup:'משנה אחת מתארת שני דינים שונים בחבית שנשברה אצל שומר. שלושה חכמים ניסו, כל אחד בדרכו, להראות ששני הדינים שייכים לאותו תנא אחד בדיוק.',
      sideA:{label:'שלושת החכמים', claim:'כל אחד הציע דרך משלו להראות ששני חלקי המשנה מתאימים לתנא אחד.'},
      sideB:{label:'רבי יוחנן', claim:'אף ניסיון לא באמת משכנע — אי אפשר לאחד את המשנה לתנא אחד.'},
      correctSide:'TIE',
      reveal:'אין כאן באמת "צד מנצח"! רבי יוחנן עצמו דחה את כל שלוש ההצעות, ואפילו הבטיח בצחוק ללוות את מי שבאמת יצליח לבית המרחץ. הגמרא בכנות משאירה את זה בלי פתרון.'},
    {id:'myst5', sugyaGate:'sugya77', title:'קביעת מחיר בשליחות יד',
      setup:'מישהו השתמש שלא ברשות בפיקדון (שליחות יד), ועכשיו צריך לקבוע לפי איזה רגע קובעים את המחיר ששולם.',
      sideA:{label:'רבי עקיבא', claim:'קובעים לפי רגע התביעה בבית דין.'},
      sideB:{label:'חכמים אחרים', claim:'קובעים לפי רגע אחר.'},
      correctSide:'A',
      reveal:'רבי עקיבא צדק (עם יוצא מן הכלל אחד — מקרה עם עדים)! ותלמידו, רב אושעיא, בכל זאת אתגר אותו בכבוד רב בעזרת מסורת סותרת מרבי יוחנן.'},
    {id:'myst6', sugyaGate:'sugya78', title:'שבירה — מתי קובעים מחיר?',
      setup:'באותו נושא של שליחות יד, הייתה גם מחלוקת בת שלושה צדדים על רגע קביעת המחיר: בית שמאי, בית הלל, ורבי עקיבא.',
      sideA:{label:'רבי עקיבא', claim:'שיטתו המיוחדת לקביעת המחיר.'},
      sideB:{label:'בית הלל', claim:'שיטה אחרת — "שעת ההוצאה", רגע הוצאת החפץ מרשות הבעלים.'},
      correctSide:'B',
      reveal:'בית הלל ניצחו! רבא עצמו פסק בסוף כל הפרשה הארוכה הזאת: הלכה כבית הלל, לא כרבי עקיבא — אחרי מסע מיוחד של רבי זירא להר צור כדי לוודא את זה.'},
    {id:'myst7', sugyaGate:'sugya81', title:'ארנק מול יין — מי צודק?',
      setup:'רב אשי שאל: העיקרון של "בסיס לשימור" (שראינו לגבי חבית יין שלמה) — האם הוא חל גם על ארנק עם מטבעות?',
      sideA:{label:'כן, חל גם על ארנק', claim:'אותו עיקרון בדיוק אמור לעבוד גם כאן.'},
      sideB:{label:'לא, זה שונה', claim:'ארנק שונה מספיק מחבית כדי שהעיקרון לא יחול.'},
      correctSide:'TIE',
      reveal:'אין תשובה! זו ממש השאלה האחרונה של כל הפרק, והגמרא עצמה משאירה אותה ב"תיקו" — ואז מיד מכריזה "הדרן עלך המפקיד", סיום הפרק. לפעמים השאלה הכי טובה היא זו שנשארת פתוחה.'},
    {id:'myst8', sugyaGate:'sugya8', title:'מי נשבע על המשכון?',
      setup:'יש משכון (חפץ שהופקד כביטחון להלוואה), והשאלה היא מי בדיוק צריך להישבע בנוגע אליו.',
      sideA:{label:'השיטה המקורית', claim:'רק צד אחד נשבע — וזהו.'},
      sideB:{label:'רב אשי', claim:'שניהם נשבעים! גם המלווה וגם הלווה, כל אחד על החלק שלו.'},
      correctSide:'B',
      reveal:'רב אשי צדק! הפתרון המפתיע שלו — ששני הצדדים נשבעים יחד — התקבל, ואפילו נתמך בפסוק ממשלי על חשיבות האמון בין אנשים.'},
    {id:'myst9', sugyaGate:'sugya30', title:'רבי עקיבא סותר את עצמו?',
      setup:'במקום אחד רבי עקיבא פוסק בחומרה (לשלם לכל אחד מחמישה תובעים שונים). במקום אחר הוא בעצמו מודה שספק לא מוציא ממון. זה נראה כמו סתירה גמורה.',
      sideA:{label:'זו סתירה אמיתית', claim:'רבי עקיבא פשוט שינה את דעתו בין המקרים.'},
      sideB:{label:'זו לא סתירה', claim:'יש הבדל עדין בין סוגי ספק שונים שמסביר את שני הפסקים.'},
      correctSide:'TIE',
      reveal:'זו לא סתירה! רבא מיישב: יש הבדל בין "ספק-ספק" (שני ספקות ביחד) לבין "ודאי-ספק" (ספק אחד ברור) — וכל מקרה הולך לפי הסוג שלו. רבי עקיבא עקבי לגמרי, רק צריך לדייק.'},
    {id:'myst10', sugyaGate:'sugya54', title:'שני מנהגים סותרים?',
      setup:'שני חכמים חלוקים על אופן החישוב הנכון למכירת יין ושמן מופקדים שהתקלקלו — ולכאורה רק אחד מהם יכול לצדוק.',
      sideA:{label:'חכם אחד', claim:'צריך לחשב לפי שיטה מסוימת.'},
      sideB:{label:'חכם שני', claim:'צריך לחשב לפי שיטה אחרת לגמרי.'},
      correctSide:'TIE',
      reveal:'שניהם צודקים! זה לא באמת ויכוח — כל אחד מהם פשוט תיאר את המנהג המקובל במקום שלו. מנהגים שונים במקומות שונים, לא מחלוקת הלכתית אמיתית.'},
    {id:'myst11', sugyaGate:'sugya31', title:'הרועה חייב או פטור?',
      setup:'כלל שלמדתם אומר: כשרכוש של שני אנשים מתערבב בלי הבחנה, השומר אחראי יותר. אבל כאן, שני אנשים הפקידו בהמות אצל רועה, והתערבב המניין — ו"כולם מודים" שהרועה בכל זאת פטור. נראה כמו סתירה.',
      sideA:{label:'יש כאן סתירה', claim:'הכלל שלמדנו פשוט לא תקף יותר.'},
      sideB:{label:'אין כאן סתירה', claim:'יש הבדל מהותי בין המקרה הזה לכלל שלמדנו.'},
      correctSide:'TIE',
      reveal:'אין סתירה! רב אשי מסביר: הבהמות נכנסו לעדר לבד, בלי שהרועה בכלל ידע או התכוון לערבב — שונה לגמרי ממקרה שבו השומר עצמו בוחר לערבב רכוש של שניים.'},
    {id:'myst12', sugyaGate:'sugya39', title:'למגע בפירות המתקלקלים',
      setup:'המשנה נחלקה: מה מותר לעשות עם פירות מופקדים שמתחילים להירקב.',
      sideA:{label:'חכמים', claim:'אסור לשומר לגעת בהם בכלל.'},
      sideB:{label:'רבן שמעון בן גמליאל', claim:'מותר, ואף רצוי, למכור אותם בבית דין לפני שיירקבו לגמרי.'},
      correctSide:'B',
      reveal:'רבן שמעון בן גמליאל צדק! כך פסקו — מכירה בבית דין נחשבת כמו החזרת אבדה לבעלים, ומצילה את הערך לפני שהוא הולך לאיבוד.'},
    {id:'myst13', sugyaGate:'sugya74', title:'מה באמת התכוון בית הלל?',
      setup:'בית הלל קבעו כלל לגבי שליחות יד, אבל הגמרא התקשתה הרבה להבין בדיוק למה הם התכוונו — יש כמה פירושים אפשריים לאותה הלכה.',
      sideA:{label:'פירוש אחד', claim:'בית הלל התכוונו לרגע ההפקדה המקורי אצל השומר.'},
      sideB:{label:'פירוש שני', claim:'בית הלל התכוונו ל"שעת ההוצאה" — רגע הוצאת החפץ מרשות הבעלים.'},
      correctSide:'B',
      reveal:'"שעת ההוצאה" היא הפירוש הנכון! והמחלוקת האמיתית בין הצדדים היא רק לגבי ירידות מחיר, לא עליות — נקודה עדינה שלקח לגמרא זמן רב להבהיר.'},
    {id:'myst14', sugyaGate:'sugya53', title:'איך קובעים את גודל התבואה?',
      setup:'יש מחלוקת איך למדוד אם כמות התבואה המופקדת נחשבת "גדולה" — ולכן זכאית לפחות הנחה על חיסרון טבעי.',
      sideA:{label:'דעה אחת', claim:'קובעים לפי סוג כלי המדידה שמשתמשים בו.'},
      sideB:{label:'דעה שנייה', claim:'קובעים לפי העונה — אם זה לפני או אחרי עונת הגשמים.'},
      correctSide:'B',
      reveal:'לפי העונה! התבואה פיזית מתנפחת מלחות בעונת הגשמים — ולכן העונה, לא הכלי, היא שקובעת כמה חיסרון נחשב סביר. אפילו כד אמיתי שהתפוצץ מרוב לחות הוכיח את זה.'},
    {id:'myst15', sugyaGate:'sugya6', title:'מספיק רק להציע לשלם?',
      setup:'שומר שכבר הציע לבעלים לשלם על חפץ שנגנב — האם זה מספיק, או שהוא עדיין צריך גם להישבע בנפרד?',
      sideA:{label:'ההנחה הפשוטה', claim:'מספיק להציע לשלם — אין צורך גם להישבע.'},
      sideB:{label:'רב הונא', claim:'גם מי שהציע לשלם חייב להישבע בנפרד, שהחפץ באמת לא ברשותו.'},
      correctSide:'B',
      reveal:'רב הונא צדק! גם הצעה לשלם לא פוטרת משבועה נפרדת — מתוך חשש עדין שמא השומר בכל זאת חמד את החפץ לעצמו.'},
    {id:'myst16', sugyaGate:'sugya2', title:'האם הכרזה כבר נחשבת תשלום?',
      setup:'שומר מכריז "הריני משלם" (אני משלם) על חפץ שנגנב, אבל עדיין לא שילם בפועל בכסף ממשי.',
      sideA:{label:'ההנחה הפשוטה', claim:'צריך תשלום ממשי — הכרזה בלבד לא מספיקה.'},
      sideB:{label:'רבי יוחנן', claim:'ההכרזה עצמה כבר נחשבת כתשלום בפועל!'},
      correctSide:'B',
      reveal:'רבי יוחנן צדק! זהו חידושו המפורסם — "הריני משלם" נחשב כתשלום ממשי, גם בלי שום שינוי בפועל. החידוש הזה כל כך חזק שהוא חזר ושימש שוב, הרבה מאוחר יותר בפרק.'},
    {id:'em_myst1', sugyaGate:'em_sugya1', title:'חצי קב בשתי אמות — מה קובע?',
      setup:'הכלל המקורי: קב פירות מפוזר בארבע אמות נחשב הפקר, כי המאמץ לאסוף אותו גדול מדי. רבי ירמיה שואל: מה עם חצי קב בשתי אמות — אותו יחס בדיוק?',
      sideA:{label:'מה שקובע זה היחס', claim:'אותו יחס בדיוק בין כמות לשטח — אז אותה מסקנה: עדיין הפקר.'},
      sideB:{label:'מה שקובע זה הערך המוחלט', claim:'חצי קב הוא כמות קטנה פחות משמעותית — אולי הבעלים כן יטרח לחזור.'},
      correctSide:'TIE',
      reveal:'אין תשובה! זו בדיוק השאלה של רבי ירמיה, וגם היא (וכל השאלות שבאות אחריה — קביים, שומשום, תמרים) נשארות בתיקו. הגמרא בכנות לא מכריעה בין שני ההסברים.'}
  ];
  var currentMystery = null, mysteryGuessed = false;
  function renderMysteryList(){
    var list = document.getElementById('mysteryList');
    list.innerHTML = '';
    MYSTERY_CASES.forEach(function(m){
      var unlocked = !!(progress[m.sugyaGate] && progress[m.sugyaGate].mastered);
      var el = document.createElement('button');
      el.className = 'unit';
      el.setAttribute('dir','rtl');
      if(!unlocked) el.setAttribute('disabled','disabled');
      el.innerHTML = '<div class="icon">'+(unlocked ? '🕵️' : '🔒')+'</div><div class="meta"><b>'+m.title+'</b><span>'+(unlocked ? 'פתוח לפענוח' : 'ייפתח אחרי שתסיימו את הסוגיה המתאימה')+'</span></div>';
      if(unlocked){ el.addEventListener('click', function(){ openMystery(m); }); }
      list.appendChild(el);
    });
  }
  function openMystery(m){
    currentMystery = m; mysteryGuessed = false;
    document.getElementById('mysterySetup').textContent = m.setup;
    var box = document.getElementById('mysteryChoices');
    box.innerHTML = '';
    document.getElementById('mysteryBanner').hidden = true;
    document.getElementById('btnMysteryNext').hidden = true;
    [['A', m.sideA], ['B', m.sideB]].forEach(function(pair){
      var side = pair[0], data = pair[1];
      var b = document.createElement('button');
      b.className = 'choice';
      b.innerHTML = '<b>'+data.label+':</b> '+data.claim;
      b.addEventListener('click', function(){ guessMystery(side); });
      box.appendChild(b);
    });
    show('mystery-detail');
  }
  function guessMystery(side){
    if(mysteryGuessed) return;
    mysteryGuessed = true;
    var m = currentMystery;
    Array.prototype.forEach.call(document.getElementById('mysteryChoices').children, function(btn){ btn.disabled = true; });
    var correct = m.correctSide !== 'TIE' && side === m.correctSide;
    var banner = document.getElementById('mysteryBanner');
    banner.hidden = false;
    banner.className = 'banner ' + (m.correctSide === 'TIE' ? 'good' : (correct ? 'great' : 'retry'));
    banner.innerHTML = '<b>'+(m.correctSide === 'TIE' ? '🤔 הפתעה!' : (correct ? '✓ ניחשתם נכון!' : '✗ לא בדיוק'))+'</b><br>'+m.reveal;
    document.getElementById('btnMysteryNext').hidden = false;
  }
  document.getElementById('btnMysteryNext').addEventListener('click', function(){ renderMysteryList(); show('mysteries'); });
  document.getElementById('btnOpenMysteries').addEventListener('click', function(){ renderMysteryList(); show('mysteries'); });
  document.getElementById('btnMysteriesBack').addEventListener('click', function(){ show('home'); });
  document.getElementById('btnMysteryDetailBack').addEventListener('click', function(){ renderMysteryList(); show('mysteries'); });

  // ---------- printable certificate ----------
  var CERT_NAME_KEY = pKey('gemaraCertName');
  function loadCertName(){
    try{ return localStorage.getItem(CERT_NAME_KEY) || activeProfile().name; }catch(e){ return activeProfile().name; }
  }
  function saveCertName(n){ try{ localStorage.setItem(CERT_NAME_KEY, n); }catch(e){} }
  function renderCertificate(){
    var name = loadCertName();
    document.getElementById('certName').textContent = name;
    document.getElementById('certNameInput').value = name;
    var decoration = selectedShopItem('shopDecoration', meta);
    document.getElementById('certificatePrintArea').dataset.decoration = decoration ? decoration.id : '';
    document.getElementById('certDecoration').hidden = !decoration;
    document.getElementById('certDecoration').textContent = decoration ? decoration.icon : '';
    var ch = activeChapter();
    var sugyaCount = ch.sugyaIds.filter(unitStudied).length;
    var stars = ch.units.reduce(function(sum,u){ return sum + ((progress[u.id] || {}).stars || 0); }, 0);
    var total = chapterTotalCount(ch);
    var done = total > 0 && chapterDoneCount(ch) === total;
    var body = done
      ? 'על השלמת כל ' + chapterFull(ch) + ' במסכת בבא מציעא (' + ch.range.replace(/^בבא מציעא, /, '') + ')!<br>' + sugyaCount + ' סוגיות, ⭐ ' + stars + ' כוכבים, ורצף של 🔥 ' + meta.streak + ' ימים.'
      : 'על ההתקדמות בלימוד ' + chapterFull(ch) + ' במסכת בבא מציעא (' + ch.range.replace(/^בבא מציעא, /, '') + '):<br>' + sugyaCount + ' סוגיות שהושלמו, ⭐ ' + stars + ' כוכבים, ורצף של 🔥 ' + meta.streak + ' ימים.';
    document.getElementById('certBody').innerHTML = body;
    var d = new Date();
    document.getElementById('certDate').textContent = 'ניתן בתאריך ' + d.getDate() + '.' + (d.getMonth()+1) + '.' + d.getFullYear();
  }
  document.getElementById('btnOpenCertificate').addEventListener('click', function(){ renderCertificate(); show('certificate'); });
  document.getElementById('btnCertUpdateName').addEventListener('click', function(){
    var n = document.getElementById('certNameInput').value.trim();
    if(!n) return;
    saveCertName(n);
    renderCertificate();
  });
  document.getElementById('btnCertPrint').addEventListener('click', function(){ window.print(); });
  document.getElementById('btnCertBack').addEventListener('click', function(){ show('home'); });

  // ---------- points system rules (one-time on first launch, reachable anytime from home) ----------
  var RULES_SEEN_KEY = pKey('gemaraRulesSeen');
  var rulesReturnTo = 'home';
  function openRules(returnTo){
    rulesReturnTo = returnTo || 'home';
    show('rules');
  }
  document.getElementById('btnOpenRules').addEventListener('click', function(){ openRules('home'); });
  document.getElementById('btnRulesContinue').addEventListener('click', function(){
    try{ localStorage.setItem(RULES_SEEN_KEY, '1'); }catch(e){}
    show(rulesReturnTo);
  });

  // ---------- "why this matters" (one-time on first launch, before the rules screen; reachable anytime) ----------
  var WHY_SEEN_KEY = pKey('gemaraWhySeen');
  var whyReturnTo = 'home';
  function openWhy(returnTo){
    whyReturnTo = returnTo || 'home';
    show('why');
  }
  document.getElementById('btnOpenWhy').addEventListener('click', function(){ openWhy('home'); });
  document.getElementById('btnWhyContinue').addEventListener('click', function(){
    try{ localStorage.setItem(WHY_SEEN_KEY, '1'); }catch(e){}
    if(whyReturnTo === 'rules'){ openRules('home'); }
    else { show(whyReturnTo); }
  });

  // only words from sugyot already mastered -- never spoils content not yet reached
  function learnedDictionary(){
    return DICTIONARY.filter(function(w){ return unitStudied(w.sugya); });
  }

  // ---------- spaced repetition (simple Leitner system, per word, across sessions) ----------
  var SRS_KEY = pKey('gemaraSrsV1');
  var SRS_INTERVALS = [0,1,3,7,14,30]; // days per box; box index = how well-known the word is
  function srsLoad(){ try{ return JSON.parse(localStorage.getItem(SRS_KEY)||'{}'); }catch(e){ return {}; } }
  var srsState = srsLoad();
  function srsSave(){ try{ localStorage.setItem(SRS_KEY, JSON.stringify(srsState)); }catch(e){} }
  function srsGet(term){ return srsState[term] || {box:0, dueDate:todayStr(), misses:0}; }
  function dueReviewWords(pool){
    var today = todayStr();
    var seen = new Set();
    return pool.filter(function(w){
      if(seen.has(w.term) || (srsState[w.term] && srsState[w.term].dueDate > today)) return false;
      seen.add(w.term);
      return true;
    });
  }
  function renderHomeSrs(pool){
    var due = dueReviewWords(pool).length;
    document.getElementById('homeSrsStatus').textContent = !pool.length
      ? 'כשתלמדו את הסוגיה הראשונה, המילים שלה יחכו לכם כאן.'
      : (due === 1 ? 'יש לך מילה אחת לחזרה היום!' : (due ? 'יש לך '+due+' מילים לחזרה היום!' : 'כל הכבוד, אין מילים שמחכות לחזרה היום.'));
    document.getElementById('btnHomeFlash').disabled = !pool.length;
  }
  function srsMarkKnow(term){
    var s = srsGet(term);
    var box = Math.min(s.box+1, SRS_INTERVALS.length-1);
    srsState[term] = {box:box, dueDate:dateStr(addDays(new Date(), SRS_INTERVALS[box])), misses:s.misses || 0};
    srsSave();
  }
  function srsMarkDontKnow(term){
    srsState[term] = {box:0, dueDate:todayStr(), misses:(srsGet(term).misses || 0)+1};
    srsSave();
  }

  // ---------- dictionary: list / flashcard mode toggle ----------
  function setDictMode(mode){
    stopSpeaking();
    document.getElementById('dictListWrap').hidden = (mode!=='list');
    document.getElementById('dictFlashWrap').hidden = (mode!=='flash');
    document.getElementById('btnDictModeList').className = 'btn ' + (mode==='list' ? 'btn-primary' : 'btn-ghost');
    document.getElementById('btnDictModeFlash').className = 'btn ' + (mode==='flash' ? 'btn-primary' : 'btn-ghost');
    if(mode==='flash') startFlashcards(false);
  }
  document.getElementById('btnDictModeList').addEventListener('click', function(){ renderDictionary(); setDictMode('list'); });
  document.getElementById('btnDictModeFlash').addEventListener('click', function(){ setDictMode('flash'); });

  var flashDeck = [], flashIdx = 0, flashRetryQueue = [], flashAllLearned = [];
  function startFlashcards(forceAll){
    var pool = learnedDictionary();
    flashAllLearned = pool;
    var due = dueReviewWords(pool);
    var sourcePool = forceAll ? pool : due;
    flashDeck = sampleWordsInterleaved(sourcePool, sourcePool.length);
    flashIdx = 0; flashRetryQueue = [];
    renderFlashcard();
  }
  function renderFlashcard(){
    stopSpeaking();
    var speak = document.getElementById('btnFlashSpeak');
    var pronunciation = document.getElementById('flashPronunciation');
    speak.hidden = true;
    pronunciation.hidden = true;
    var empty = document.getElementById('flashEmpty');
    var caughtUp = document.getElementById('flashCaughtUpWrap');
    if(flashAllLearned.length === 0){
      empty.hidden = false;
      caughtUp.hidden = true;
      document.getElementById('flashProgress').textContent = '';
      document.getElementById('flashCardFront').textContent = '—';
      document.getElementById('flashCardBack').hidden = true;
      document.getElementById('flashFlipRow').hidden = true;
      document.getElementById('flashKnowRow').hidden = true;
      document.getElementById('flashRestartRow').hidden = true;
      return;
    }
    empty.hidden = true;
    if(flashDeck.length === 0){
      caughtUp.hidden = false;
      document.getElementById('flashProgress').textContent = '';
      document.getElementById('flashCardFront').textContent = '—';
      document.getElementById('flashCardBack').hidden = true;
      document.getElementById('flashFlipRow').hidden = true;
      document.getElementById('flashKnowRow').hidden = true;
      document.getElementById('flashRestartRow').hidden = true;
      return;
    }
    caughtUp.hidden = true;
    if(flashIdx >= flashDeck.length){
      if(flashRetryQueue.length){
        flashDeck = sampleWordsInterleaved(flashRetryQueue, flashRetryQueue.length);
        flashRetryQueue = [];
        flashIdx = 0;
      } else {
        document.getElementById('flashProgress').textContent = '🎉';
        document.getElementById('flashCardFront').textContent = 'עברתם על כל הכרטיסיות!';
        document.getElementById('flashCardBack').hidden = true;
        document.getElementById('flashFlipRow').hidden = true;
        document.getElementById('flashKnowRow').hidden = true;
        document.getElementById('flashRestartRow').hidden = false;
        return;
      }
    }
    document.getElementById('flashRestartRow').hidden = true;
    document.getElementById('flashKnowRow').hidden = true;
    document.getElementById('flashFlipRow').hidden = false;
    document.getElementById('flashCardBack').hidden = true;
    var w = flashDeck[flashIdx];
    speak.hidden = false;
    var reading = aramaicReading(w.term);
    if(reading){
      var latin = document.createElement('bdi');
      latin.dir = 'ltr'; latin.lang = 'en'; latin.textContent = reading[1];
      pronunciation.replaceChildren('הגייה: '+reading[0]+' · ',latin);
      pronunciation.hidden = false;
    }
    document.getElementById('flashCardFront').textContent = displayText(w.term);
    document.getElementById('flashCardBack').textContent = w.meaning;
    document.getElementById('flashProgress').textContent = (flashIdx+1)+' / '+flashDeck.length;
  }
  document.getElementById('btnFlashSpeak').addEventListener('click',function(){
    if(flashDeck[flashIdx]) speakText(flashDeck[flashIdx].term,this,true);
  });
  document.getElementById('btnFlashFlip').addEventListener('click', function(){
    document.getElementById('flashCardBack').hidden = false;
    document.getElementById('flashFlipRow').hidden = true;
    document.getElementById('flashKnowRow').hidden = false;
  });
  document.getElementById('btnFlashKnow').addEventListener('click', function(){
    srsMarkKnow(flashDeck[flashIdx].term);
    logActiveDay(); saveMeta(); renderTop();
    flashIdx++;
    renderFlashcard();
  });
  document.getElementById('btnFlashDontKnow').addEventListener('click', function(){
    srsMarkDontKnow(flashDeck[flashIdx].term);
    logActiveDay(); saveMeta(); renderTop();
    flashRetryQueue.push(flashDeck[flashIdx]);
    flashIdx++;
    renderFlashcard();
  });
  document.getElementById('btnFlashRestart').addEventListener('click', function(){ startFlashcards(false); });
  document.getElementById('btnFlashForceAll').addEventListener('click', function(){ startFlashcards(true); });

  // ---------- parent quiz (oral exam: a parent/sibling judges, feeds the same SRS memory model) ----------
  var pqDeck = [], pqIdx = 0, pqCorrect = 0;
  function startParentQuiz(){
    var pool = learnedDictionary();
    pqDeck = sampleWordsInterleaved(pool, Math.min(10, pool.length));
    pqIdx = 0; pqCorrect = 0;
    renderParentQuiz();
  }
  function renderParentQuiz(){
    if(pqIdx >= pqDeck.length){ finishParentQuiz(); return; }
    var w = pqDeck[pqIdx];
    document.getElementById('pqTerm').textContent = displayText(w.term);
    document.getElementById('pqAnswer').textContent = w.meaning;
    document.getElementById('pqAnswer').hidden = true;
    document.getElementById('pqRevealRow').hidden = false;
    document.getElementById('pqJudgeRow').hidden = true;
    document.getElementById('pqProgress').textContent = (pqIdx+1)+' / '+pqDeck.length;
  }
  document.getElementById('btnPqReveal').addEventListener('click', function(){
    document.getElementById('pqAnswer').hidden = false;
    document.getElementById('pqRevealRow').hidden = true;
    document.getElementById('pqJudgeRow').hidden = false;
  });
  document.getElementById('btnPqCorrect').addEventListener('click', function(){
    srsMarkKnow(pqDeck[pqIdx].term);
    pqCorrect++;
    pqIdx++;
    renderParentQuiz();
  });
  document.getElementById('btnPqWrong').addEventListener('click', function(){
    srsMarkDontKnow(pqDeck[pqIdx].term);
    pqIdx++;
    renderParentQuiz();
  });
  function finishParentQuiz(){
    logActiveDay();
    saveMeta();
    document.getElementById('summaryTitle').textContent = 'סיימתם מבחן בעל-פה! 🗣️';
    document.getElementById('summaryText').textContent = 'הילד/ה ענה/תה נכון על '+pqCorrect+' מתוך '+pqDeck.length+' מילים. תודה שלקחתם חלק פעיל בתרגול!';
    show('summary');
  }
  document.getElementById('btnPqExit').addEventListener('click', function(){ renderParentDashboard(); show('parent-dashboard'); });
  document.getElementById('btnParentQuiz').addEventListener('click', function(){
    if(!parentUnlocked) return;
    withContent(this,loadReviewContent,function(){
      if(learnedDictionary().length < 4) return;
      startParentQuiz();
      show('parentquiz');
    });
  });

  // ---------- Aramaic-Hebrew general dictionary (ported from the standalone "מילון ארמי עברי" app) ----------
  var ARAM_LEVEL_SIZE = 50;
  var ARAM_N_LEVELS = 0;
  var aramTab = 'home';
  var ARAM_TABS = [
    ['home', 'בית'],
    ['dict', 'מילון'],
    ['flash', 'כרטיסיות'],
    ['drill', 'תרגול'],
    ['quiz', 'מבחן'],
    ['extra', 'צירופים וחכמים']
  ];
  function aramEsc(s){ return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;'); }
  function aramFmt(n){ return n.toLocaleString('en-US'); }
  function aramNorm(s){
    return (s||'').replace(/[֑-ׇ]/g,'').replace(/ך/g,'כ').replace(/ם/g,'מ').replace(/ן/g,'נ').replace(/ף/g,'פ').replace(/ץ/g,'צ').trim();
  }
  function aramVariants(he){
    var parts = (he||'').split(/[\/,]/).map(function(s){ return s.trim(); }).filter(function(s){ return s.length>1; });
    parts.push((he||'').split('(')[0].trim());
    return parts.map(aramNorm);
  }
  function aramLevelSelectHtml(id, sel){
    var h = '<select id="'+id+'"><option value="0">כל המילים</option>';
    for(var i=1;i<=ARAM_N_LEVELS;i++){
      var lo = (i-1)*ARAM_LEVEL_SIZE+1, hi = Math.min(i*ARAM_LEVEL_SIZE, ARAM_WORDS.length);
      h += '<option value="'+i+'"'+(i===sel?' selected':'')+'>רמה '+i+' ('+lo+'–'+hi+')</option>';
    }
    return h + '</select>';
  }
  function aramSliceLevel(lvl){
    if(!lvl) return ARAM_WORDS;
    return ARAM_WORDS.slice((lvl-1)*ARAM_LEVEL_SIZE, lvl*ARAM_LEVEL_SIZE);
  }
  function renderAramTabs(){
    var nav = document.getElementById('aramTabs');
    nav.innerHTML = '';
    ARAM_TABS.forEach(function(t){
      var b = document.createElement('button');
      b.textContent = t[1];
      if(t[0]===aramTab) b.className = 'active';
      b.addEventListener('click', function(){ aramTab = t[0]; renderAram(); });
      nav.appendChild(b);
    });
  }
  function renderAramHome(){
    var el = document.getElementById('aramContent');
    el.innerHTML =
      '<div class="gemara-card">' +
        '<h3 style="margin-bottom:10px">איך לומדים?</h3>' +
        '<p class="lede">מתחילים מרמה 1 (50 המילים הנפוצות ביותר), עוברים על המילון, משננים עם כרטיסיות, מתרגלים כתיבה, ובודקים את עצמכם במבחן.</p>' +
        '<div class="aram-stat-grid">' +
          '<div class="aram-stat"><b>'+aramFmt(ARAM_STATS.totalTokens)+'</b><span>מילים נסרקו בגמרא</span></div>' +
          '<div class="aram-stat"><b>'+aramFmt(ARAM_STATS.uniqueWords)+'</b><span>מילים ייחודיות</span></div>' +
          '<div class="aram-stat"><b>'+ARAM_STATS.entries+'</b><span>ערכי מילון</span></div>' +
          '<div class="aram-stat"><b>'+ARAM_STATS.tractates+'</b><span>מסכתות</span></div>' +
          '<div class="aram-stat"><b>'+ARAM_PHRASES.length+'</b><span>צירופים נפוצים</span></div>' +
          '<div class="aram-stat"><b>'+ARAM_SAGES.length+'</b><span>תנאים ואמוראים</span></div>' +
        '</div>' +
        '<div class="btn-row" style="justify-content:center;margin-top:18px">' +
          '<button class="btn btn-primary" id="aramGoFlash">התחל שינון ←</button>' +
          '<button class="btn btn-ghost" id="aramGoDict">פתח מילון</button>' +
        '</div>' +
      '</div>';
    document.getElementById('aramGoFlash').addEventListener('click', function(){ aramTab='flash'; renderAram(); });
    document.getElementById('aramGoDict').addEventListener('click', function(){ aramTab='dict'; renderAram(); });
  }
  var aramDictQ = '', aramDictLvl = 0;
  function renderAramDict(){
    var el = document.getElementById('aramContent');
    el.innerHTML =
      '<input type="search" class="aram-search" id="aramDq" placeholder="חפש מילה בארמית או בעברית..." value="'+aramEsc(aramDictQ)+'">' +
      '<div class="aram-controls">'+aramLevelSelectHtml('aramDlvl', aramDictLvl)+'</div>' +
      '<div class="dict-list" id="aramDrows"></div>' +
      '<p class="lede" id="aramDcount" style="margin-top:8px"></p>';
    function draw(){
      stopSpeaking();
      var pool = aramSliceLevel(aramDictLvl);
      var q = aramDictQ.trim();
      var rows = q ? pool.filter(function(w){ return w.term.indexOf(q)!==-1 || w.meaning.indexOf(q)!==-1 || w.note.indexOf(q)!==-1; }) : pool;
      var list = document.getElementById('aramDrows');
      list.innerHTML = '';
      rows.forEach(function(w){
        var rank = ARAM_WORDS.indexOf(w)+1;
        var row = document.createElement('div');
        row.className = 'aram-dict-row';
        row.innerHTML = '<b>'+aramEsc(w.term)+'</b><span class="meaning">'+aramEsc(w.meaning)+'</span>' +
          (w.note ? '<span class="note">'+aramEsc(w.note)+'</span>' : '') +
          '<span class="freq">מס\' '+rank+' · '+aramFmt(w.freq)+'</span>';
        addWordAudio(row,w.term,true);
        list.appendChild(row);
      });
      document.getElementById('aramDcount').textContent = rows.length + ' מילים';
    }
    document.getElementById('aramDq').addEventListener('input', function(e){ aramDictQ = e.target.value; draw(); });
    document.getElementById('aramDlvl').addEventListener('change', function(e){ aramDictLvl = +e.target.value; draw(); });
    draw();
  }
  var aramFc = null;
  function renderAramFlashHome(){
    var el = document.getElementById('aramContent');
    el.innerHTML =
      '<div class="gemara-card" style="max-width:520px;margin:0 auto">' +
        '<h3>כרטיסיות שינון</h3>' +
        '<p class="lede">הקלידו את התשובה — המערכת בודקת ומציגה את התשובה הנכונה</p>' +
        '<div class="aram-controls" style="justify-content:center">' +
          '<label>רמה: '+aramLevelSelectHtml('aramFlvl',1)+'</label>' +
          '<label>כיוון: <select id="aramFdir">' +
            '<option value="a2h">ארמית ← עברית</option>' +
            '<option value="h2a">עברית ← ארמית</option>' +
            '<option value="mix">מעורבב</option>' +
          '</select></label>' +
        '</div>' +
        '<button class="btn btn-primary" id="aramFstart">התחל</button>' +
      '</div>';
    document.getElementById('aramFstart').addEventListener('click', function(){
      aramFc = {
        deck: shuffleArr(aramSliceLevel(+document.getElementById('aramFlvl').value).slice()),
        dir: document.getElementById('aramFdir').value,
        i:0, known:0, wrong:[]
      };
      aramFcCard();
    });
  }
  function aramFcCard(){
    stopSpeaking();
    var el = document.getElementById('aramContent');
    if(aramFc.i >= aramFc.deck.length){
      var pct = Math.round(aramFc.known/(aramFc.known+aramFc.wrong.length)*100) || 0;
      el.innerHTML =
        '<div class="gemara-card" style="max-width:520px;margin:0 auto">' +
          '<h3>סיום סבב!</h3>' +
          '<div class="aram-stat" style="margin-top:14px"><b style="font-size:47.5px">'+pct+'%</b><span>'+aramFc.known+' ידעתם · '+aramFc.wrong.length+' טעיתם</span></div>' +
          (aramFc.wrong.length ? '<div class="aram-chips">'+aramFc.wrong.map(function(w){ return '<span class="aram-chip">'+aramEsc(w.term)+' — '+aramEsc(w.meaning)+'</span>'; }).join('')+'</div>' : '') +
          '<div class="btn-row" style="justify-content:center;margin-top:16px">' +
            (aramFc.wrong.length ? '<button class="btn btn-primary" id="aramFwrong">חזרו על הטעויות</button>' : '') +
            '<button class="btn btn-ghost" id="aramFagain">סבב חדש</button>' +
            '<button class="btn btn-ghost" id="aramFmenu">תפריט</button>' +
          '</div>' +
        '</div>';
      if(document.getElementById('aramFwrong')){
        document.getElementById('aramFwrong').addEventListener('click', function(){
          aramFc.deck = shuffleArr(aramFc.wrong.slice()); aramFc.i=0; aramFc.known=0; aramFc.wrong=[]; aramFcCard();
        });
      }
      document.getElementById('aramFagain').addEventListener('click', function(){
        aramFc.deck = shuffleArr(aramFc.deck.slice()); aramFc.i=0; aramFc.known=0; aramFc.wrong=[]; aramFcCard();
      });
      document.getElementById('aramFmenu').addEventListener('click', function(){ aramFc=null; renderAram(); });
      return;
    }
    var w = aramFc.deck[aramFc.i];
    var rev = aramFc.dir === 'h2a' || (aramFc.dir === 'mix' && Math.random() < 0.5);
    var q = rev ? w.meaning : w.term;
    var a = rev ? w.term : w.meaning;
    var accept = rev ? [aramNorm(w.term)] : aramVariants(w.meaning);
    el.innerHTML =
      '<div style="max-width:520px;margin:0 auto">' +
        '<p class="lede" style="text-align:center">כרטיס '+(aramFc.i+1)+' מתוך '+aramFc.deck.length+' · צדקתם: '+aramFc.known+'</p>' +
        '<div class="aram-card">' +
          '<div class="aram-q">'+aramEsc(q)+'</div>' +
          (w.note && !rev ? '<div class="aram-hint">'+aramEsc(w.note)+'</div>' : '') +
          '<div id="aramFresult" style="margin-top:14px"></div>' +
        '</div>' +
        '<input class="aram-input" id="aramFinput" placeholder="כתבו את התשובה..." autocomplete="off" style="margin-top:16px">' +
        '<div class="btn-row" style="justify-content:center;margin-top:14px">' +
          '<button class="btn btn-primary" id="aramFcheck">בדוק</button>' +
          '<button class="btn btn-ghost" id="aramFreveal">לא יודע — גלה תשובה</button>' +
          '<button class="btn btn-primary" id="aramFnext" style="display:none">הבא ←</button>' +
        '</div>' +
        '<div class="btn-row" style="justify-content:center"><button class="btn btn-ghost" id="aramFstop">סיים סבב</button></div>' +
      '</div>';
    var inp = document.getElementById('aramFinput');
    var res = document.getElementById('aramFresult');
    addWordAudio(el.querySelector('.aram-card'),q,!rev);
    inp.focus();
    function finish(ok){
      if(ok) aramFc.known++; else aramFc.wrong.push(w);
      res.innerHTML = '<div class="banner '+(ok?'great':'retry')+'">'+(ok?'✓ נכון!':'✗ לא נכון')+' — התשובה: <b>'+aramEsc(a)+'</b></div>';
      if(rev) addWordAudio(res,w.term,true);
      inp.disabled = true;
      document.getElementById('aramFcheck').style.display = 'none';
      document.getElementById('aramFreveal').style.display = 'none';
      document.getElementById('aramFnext').style.display = '';
      document.getElementById('aramFnext').focus();
    }
    function check(){ finish(accept.indexOf(aramNorm(inp.value)) !== -1); }
    inp.addEventListener('keydown', function(e){ if(e.key==='Enter'){ if(!inp.disabled) check(); else { aramFc.i++; aramFcCard(); } } });
    document.getElementById('aramFcheck').addEventListener('click', check);
    document.getElementById('aramFreveal').addEventListener('click', function(){ finish(false); });
    document.getElementById('aramFnext').addEventListener('click', function(){ aramFc.i++; aramFcCard(); });
    document.getElementById('aramFstop').addEventListener('click', function(){ aramFc.i = aramFc.deck.length; aramFcCard(); });
  }
  var aramDr = null;
  function renderAramDrillHome(){
    var el = document.getElementById('aramContent');
    el.innerHTML =
      '<div class="gemara-card" style="max-width:520px;margin:0 auto">' +
        '<h3>תרגול כתיבה</h3>' +
        '<p class="lede">הקלידו את התרגום לעברית של המילה הארמית</p>' +
        '<div class="aram-controls" style="justify-content:center">' +
          '<label>רמה: '+aramLevelSelectHtml('aramRlvl',1)+'</label>' +
          '<label>מספר שאלות: <select id="aramRn"><option>15</option><option>10</option><option>25</option></select></label>' +
        '</div>' +
        '<button class="btn btn-primary" id="aramRstart">התחל</button>' +
      '</div>';
    document.getElementById('aramRstart').addEventListener('click', function(){
      var lvl = +document.getElementById('aramRlvl').value;
      var n = +document.getElementById('aramRn').value;
      aramDr = { deck: shuffleArr(aramSliceLevel(lvl).slice()).slice(0,n), i:0, right:0, wrong:[] };
      aramDrQ();
    });
  }
  function aramDrQ(){
    var el = document.getElementById('aramContent');
    if(aramDr.i >= aramDr.deck.length){
      el.innerHTML =
        '<div class="gemara-card" style="max-width:520px;margin:0 auto">' +
          '<h3>סיום תרגול</h3>' +
          '<div class="aram-stat" style="margin-top:14px"><b style="font-size:47.5px">'+aramDr.right+'/'+aramDr.deck.length+'</b><span>תשובות נכונות</span></div>' +
          (aramDr.wrong.length ? '<div class="aram-chips">'+aramDr.wrong.map(function(w){ return '<span class="aram-chip">'+aramEsc(w.term)+' — '+aramEsc(w.meaning)+'</span>'; }).join('')+'</div>' : '') +
          '<div class="btn-row" style="justify-content:center;margin-top:16px">' +
            (aramDr.wrong.length ? '<button class="btn btn-primary" id="aramRwrong">תרגלו את הטעויות</button>' : '') +
            '<button class="btn btn-ghost" id="aramRmenu">חזרה</button>' +
          '</div>' +
        '</div>';
      if(document.getElementById('aramRwrong')){
        document.getElementById('aramRwrong').addEventListener('click', function(){
          aramDr.deck = shuffleArr(aramDr.wrong.slice()); aramDr.i=0; aramDr.right=0; aramDr.wrong=[]; aramDrQ();
        });
      }
      document.getElementById('aramRmenu').addEventListener('click', function(){ aramDr=null; renderAram(); });
      return;
    }
    var w = aramDr.deck[aramDr.i];
    el.innerHTML =
      '<div style="max-width:520px;margin:0 auto">' +
        '<div class="aram-progress-bar"><div style="width:'+(aramDr.i/aramDr.deck.length*100)+'%"></div></div>' +
        '<p class="lede" style="text-align:center">שאלה '+(aramDr.i+1)+'/'+aramDr.deck.length+' · נכון: '+aramDr.right+'</p>' +
        '<div class="aram-card" style="min-height:90px"><div class="aram-q">'+aramEsc(w.term)+'</div></div>' +
        '<input class="aram-input" id="aramRinput" placeholder="כתבו את התרגום..." autocomplete="off" style="margin-top:16px">' +
        '<div class="banner" id="aramRfb" style="display:none;text-align:center"></div>' +
        '<div class="btn-row" style="justify-content:center;margin-top:14px">' +
          '<button class="btn btn-primary" id="aramRcheck">בדוק</button>' +
          '<button class="btn btn-ghost" id="aramRskip">דלג</button>' +
          '<button class="btn btn-ghost" id="aramRquit">סיים</button>' +
        '</div>' +
      '</div>';
    var inp = document.getElementById('aramRinput');
    inp.focus();
    function check(){
      var ok = aramVariants(w.meaning).indexOf(aramNorm(inp.value)) !== -1;
      var fb = document.getElementById('aramRfb');
      fb.style.display = '';
      if(ok){
        aramDr.right++;
        fb.className = 'banner great';
        fb.textContent = '✓ נכון! ' + w.meaning;
        aramDr.i++;
        setTimeout(aramDrQ, 700);
      } else {
        fb.className = 'banner retry';
        fb.textContent = '✗ התשובה: ' + w.meaning;
        aramDr.wrong.push(w);
        aramDr.i++;
        setTimeout(aramDrQ, 1400);
      }
      inp.disabled = true;
      document.getElementById('aramRcheck').disabled = true;
      document.getElementById('aramRskip').disabled = true;
    }
    inp.addEventListener('keydown', function(e){ if(e.key==='Enter') check(); });
    document.getElementById('aramRcheck').addEventListener('click', check);
    document.getElementById('aramRskip').addEventListener('click', function(){ aramDr.wrong.push(w); aramDr.i++; aramDrQ(); });
    document.getElementById('aramRquit').addEventListener('click', function(){ aramDr.i = aramDr.deck.length; aramDrQ(); });
  }
  var aramQz = null;
  function renderAramQuizHome(){
    var el = document.getElementById('aramContent');
    el.innerHTML =
      '<div class="gemara-card" style="max-width:520px;margin:0 auto">' +
        '<h3>מבחן אמריקאי</h3>' +
        '<p class="lede">בחרו את התרגום הנכון לכל מילה ארמית</p>' +
        '<div class="aram-controls" style="justify-content:center">' +
          '<label>רמה: '+aramLevelSelectHtml('aramQlvl',1)+'</label>' +
          '<label>שאלות: <select id="aramQn"><option>10</option><option selected>20</option><option>30</option></select></label>' +
        '</div>' +
        '<button class="btn btn-primary" id="aramQstart">התחל מבחן</button>' +
      '</div>';
    document.getElementById('aramQstart').addEventListener('click', function(){
      var pool = aramSliceLevel(+document.getElementById('aramQlvl').value);
      var n = Math.min(+document.getElementById('aramQn').value, pool.length);
      var picked = shuffleArr(pool.slice()).slice(0,n);
      aramQz = {
        qs: picked.map(function(w){
          var distract = shuffleArr(pool.filter(function(x){ return x.term!==w.term && x.meaning!==w.meaning; }).slice()).slice(0,3).map(function(x){ return x.meaning; });
          var opts = shuffleArr([w.meaning].concat(distract));
          return {term:w.term, meaning:w.meaning, opts:opts, pick:-1};
        }),
        i:0, done:false
      };
      aramQzQ();
    });
  }
  function aramQzQ(){
    if(aramQz.done){ aramQzResult(); return; }
    var el = document.getElementById('aramContent');
    var q = aramQz.qs[aramQz.i];
    el.innerHTML =
      '<div style="max-width:560px;margin:0 auto">' +
        '<div class="aram-progress-bar"><div style="width:'+(aramQz.i/aramQz.qs.length*100)+'%"></div></div>' +
        '<h3 style="margin-bottom:8px">שאלה '+(aramQz.i+1)+'/'+aramQz.qs.length+': מה התרגום של <span style="color:var(--gold)">'+aramEsc(q.term)+'</span>?</h3>' +
        '<div class="aram-opts" id="aramQopts"></div>' +
        '<div class="btn-row" style="justify-content:center;margin-top:16px">' +
          '<button class="btn btn-primary" id="aramQnext" '+(q.pick<0?'disabled':'')+'>'+(aramQz.i===aramQz.qs.length-1?'סיים מבחן':'הבא ←')+'</button>' +
          (aramQz.i>0 ? '<button class="btn btn-ghost" id="aramQprev">→ קודם</button>' : '') +
        '</div>' +
      '</div>';
    var optsEl = document.getElementById('aramQopts');
    q.opts.forEach(function(o, j){
      var b = document.createElement('button');
      b.className = 'aram-opt' + (q.pick===j ? ' pick' : '');
      b.innerHTML = '<b style="color:var(--gold)">'+'אבגד'[j]+'.</b> '+aramEsc(o);
      b.addEventListener('click', function(){ q.pick = j; aramQzQ(); });
      optsEl.appendChild(b);
    });
    document.getElementById('aramQnext').addEventListener('click', function(){
      if(aramQz.i === aramQz.qs.length-1){ aramQz.done = true; aramQzResult(); }
      else { aramQz.i++; aramQzQ(); }
    });
    var pv = document.getElementById('aramQprev');
    if(pv) pv.addEventListener('click', function(){ aramQz.i--; aramQzQ(); });
  }
  function aramQzResult(){
    var el = document.getElementById('aramContent');
    var right = aramQz.qs.filter(function(q){ return q.pick === q.opts.indexOf(q.meaning); }).length;
    var pct = Math.round(right/aramQz.qs.length*100);
    el.innerHTML =
      '<div class="gemara-card" style="max-width:560px;margin:0 auto">' +
        '<h3>תוצאות המבחן</h3>' +
        '<div class="aram-stat" style="margin-top:14px"><b style="font-size:53px">'+pct+'%</b><span>'+right+' מתוך '+aramQz.qs.length+' נכון</span></div>' +
        '<div class="btn-row" style="justify-content:center;margin-top:16px">' +
          '<button class="btn btn-primary" id="aramQrev">סקור תשובות</button>' +
          '<button class="btn btn-ghost" id="aramQmenu">מבחן חדש</button>' +
        '</div>' +
      '</div>' +
      '<div class="dict-list" id="aramQrevList" style="display:none;margin-top:14px"></div>';
    document.getElementById('aramQrev').addEventListener('click', function(){
      var list = document.getElementById('aramQrevList');
      if(list.style.display === 'none'){
        list.innerHTML = '';
        aramQz.qs.forEach(function(q){
          var ok = q.pick === q.opts.indexOf(q.meaning);
          var row = document.createElement('div');
          row.className = 'dict-item';
          row.innerHTML = '<b>'+aramEsc(q.term)+'</b><span>נכון: '+aramEsc(q.meaning)+' · בחרתם: '+(q.pick>=0?aramEsc(q.opts[q.pick]):'—')+'</span>';
          row.style.borderRight = '4px solid ' + (ok ? 'var(--good)' : 'var(--warn)');
          list.appendChild(row);
        });
        list.style.display = '';
      } else {
        list.style.display = 'none';
      }
    });
    document.getElementById('aramQmenu').addEventListener('click', function(){ aramQz=null; renderAram(); });
  }
  function renderAramExtra(){
    var el = document.getElementById('aramContent');
    var html = '<h3 style="margin-bottom:8px">צירופים ומבטאים נפוצים בסוגיה</h3><div class="dict-list">';
    ARAM_PHRASES.forEach(function(p){
      html += '<div class="dict-item"><b>'+aramEsc(p.term)+'</b><span>'+aramEsc(p.meaning)+(p.note?' — '+aramEsc(p.note):'')+'</span></div>';
    });
    html += '</div><h3 style="margin:22px 0 8px">תנאים ואמוראים מרכזיים</h3><div class="dict-list">';
    ARAM_SAGES.forEach(function(s){
      html += '<div class="dict-item"><b>'+aramEsc(s.name)+'</b><span>'+aramEsc(s.desc)+'</span></div>';
    });
    html += '</div>';
    el.innerHTML = html;
  }
  function renderAram(){
    stopSpeaking();
    renderAramTabs();
    if(aramTab==='home') renderAramHome();
    else if(aramTab==='dict') renderAramDict();
    else if(aramTab==='flash'){ if(!aramFc) renderAramFlashHome(); else aramFcCard(); }
    else if(aramTab==='drill'){ if(!aramDr) renderAramDrillHome(); else aramDrQ(); }
    else if(aramTab==='quiz'){ if(!aramQz) renderAramQuizHome(); else aramQzQ(); }
    else if(aramTab==='extra') renderAramExtra();
  }
  var aramReturnTo = 'map';
  document.getElementById('btnAramDict').addEventListener('click', function(){
    withContent(this,loadAramaic,function(){
      aramReturnTo = currentView;
      aramTab = 'home'; aramFc=null; aramDr=null; aramQz=null;
      renderAram();
      show('arampedia');
    });
  });
  document.getElementById('btnAramExit').addEventListener('click', function(){ show(aramReturnTo); });

  // ---------- daily review and shop ----------
  document.getElementById('btnHomeFlash').addEventListener('click', function(){
    withContent(this,loadReviewContent,function(){
      dictionaryReturnTo = 'home';
      document.getElementById('dictSearch').value = '';
      setDictMode('flash');
      show('dictionary');
    });
  });

  var SHOP_GROUPS = [
    {title:'הגנה על הרצף', items:[
      {id:'freeze', icon:'🛡️', title:'שומר רצף', price:25, desc:'מופעל אוטומטית ביום לימוד אחד שהתפספס, בלי לאבד רצף או מטבעות על אותו יום. שבת ויום טוב לא צורכים שומר.'}
    ]},
    {title:'אווטארים', slot:'shopAvatar', items:[
      {id:'', icon:'👤', title:'אווטאר רגיל', price:0},
      {id:'owl', icon:'🦉', title:'ינשוף חכם', price:20},
      {id:'lion', icon:'🦁', title:'אריה של תורה', price:35}
    ]},
    {title:'ערכות צבעים', slot:'shopTheme', items:[
      {id:'', icon:'📜', title:'קלף קלאסי', price:0},
      {id:'day', icon:'☀️', title:'בית מדרש ביום', price:30},
      {id:'night', icon:'🌙', title:'בית מדרש בלילה', price:30}
    ]},
    {title:'עיטורים לתעודה', slot:'shopDecoration', items:[
      {id:'', icon:'📄', title:'ללא עיטור', price:0},
      {id:'crown', icon:'👑', title:'כתר תורה', price:40},
      {id:'laurel', icon:'🌿', title:'זר עלים', price:40}
    ]}
  ];
  var MAX_FREEZES = 3;

  function selectedShopItem(slot, state){
    var selection = state && state[slot];
    if(!selection || !Array.isArray(state.shopOwned) || !state.shopOwned.includes(selection)) return null;
    var group = SHOP_GROUPS.find(function(g){ return g.slot === slot; });
    return group.items.find(function(item){ return item.id === selection; }) || null;
  }
  function profileAvatar(p){
    var state = p.id === ACTIVE_PROFILE_ID ? meta : null;
    if(!state){
      try{ state = JSON.parse(localStorage.getItem('gemaraMetaV1:'+p.id)); }catch(e){}
    }
    var selected = selectedShopItem('shopAvatar', state);
    return selected ? selected.icon : (p.icon || '👤');
  }
  function applyStudyTheme(){
    var selected = selectedShopItem('shopTheme', meta);
    document.documentElement.dataset.studyTheme = selected ? selected.id : '';
  }
  function renderShop(message, focusKey){
    document.getElementById('shopBalance').textContent = '🪙 '+meta.coins+' מטבעות · 🛡️ '+meta.streakFreezes+' מתוך '+MAX_FREEZES+' שומרי רצף בתיק';
    document.getElementById('shopMessage').textContent = message || '';
    var catalog = document.getElementById('shopCatalog');
    catalog.replaceChildren();
    SHOP_GROUPS.forEach(function(group){
      var title = document.createElement('h3'); title.textContent = group.title;
      var grid = document.createElement('div'); grid.className = 'feature-grid';
      group.items.forEach(function(item){
        var freeze = !group.slot;
        var owned = !freeze && (!item.price || meta.shopOwned.includes(item.id));
        var selected = owned && (selectedShopItem(group.slot, meta) || {id:''}).id === item.id;
        var full = freeze && meta.streakFreezes >= MAX_FREEZES;
        var card = document.createElement('div'); card.className = 'feature-card';
        var itemTitle = document.createElement('h4'); itemTitle.textContent = item.icon+' '+item.title;
        var description = document.createElement('p');
        description.textContent = item.desc || (!item.price ? 'כלול תמיד' : owned ? 'כבר בבעלותכם' : 'מחיר: '+item.price+' מטבעות');
        var button = document.createElement('button');
        button.className = 'btn '+(owned ? 'btn-ghost' : 'btn-primary');
        button.type = 'button';
        button.dataset.shopItem = (group.slot || 'freeze')+':'+item.id;
        button.disabled = selected || full || (!owned && meta.coins < item.price);
        button.textContent = selected ? 'בשימוש ✓' : full ? 'התיק מלא' : owned ? 'בחירה' : meta.coins < item.price ? 'אין מספיק מטבעות' : 'קנייה ב־'+item.price+' 🪙';
        button.setAttribute('aria-label', button.textContent+' — '+item.title);
        button.addEventListener('click', function(){
          function apply(){
            touchDailyActivity();
            if(!owned && (meta.coins < item.price || (freeze && meta.streakFreezes >= MAX_FREEZES))){
              renderShop('אי אפשר להשלים את הרכישה כרגע.', button.dataset.shopItem);
              return;
            }
            if(!owned) meta.coins -= item.price;
            if(freeze) meta.streakFreezes++;
            else {
              if(!owned) meta.shopOwned.push(item.id);
              meta[group.slot] = item.id;
            }
            saveMeta();
            applyStudyTheme();
            renderTop();
            renderShop((owned ? 'נבחר: ' : 'נרכש: ')+item.title, button.dataset.shopItem);
          }
          if(owned) apply();
          else confirmCoinAction(item.icon+' '+item.title, 'לקנות תמורת '+item.price+' מטבעות?', 'כן, לקנות', apply);
        });
        card.append(itemTitle, description, button);
        grid.appendChild(card);
      });
      catalog.append(title, grid);
    });
    if(focusKey){
      var focusButton = Array.from(catalog.querySelectorAll('button')).find(function(b){ return b.dataset.shopItem === focusKey; });
      (focusButton && !focusButton.disabled ? focusButton : document.getElementById('btnShopBack')).focus();
    }
  }
  document.getElementById('btnShop').addEventListener('click', function(){
    touchDailyActivity();
    renderTop();
    renderShop();
    show('shop');
  });
  document.getElementById('btnShopBack').addEventListener('click', function(){ show('home'); });

  // ---------- shakla vetarya ----------
  var FLOW_MODELS = {
    sugya1:[
      ['משנה','המשנה נותנת לשומר ששילם את הכפל כשנמצא הגנב, ומזכירה גם בהמה וגם כלים.'],
      ['קושיה','רמי בר חמא מקשה: איך אפשר להעביר לשומר זכות לכפל שעוד לא בא לעולם?'],
      ['תירוץ','רבא מסביר שהבעלים מתנה מראש: אם תשלם לי על הבהמה שנגנבה, הבהמה תהיה שלך בתנאי שנקבע מההתחלה.'],
      ['סייג','ההקנאה כוללת רווח חיצוני כמו כפל, ולא רווח מגוף הבהמה, כמו צמר וולדות.']
    ],
    sugya4:[
      ['ראיה לכאורה','הברייתא אומרת ששואל שקידם לשלם זוכה בכפל. נראה שלא די בהכרזה.'],
      ['תירוץ','אפשר לקרוא ״קידם״ כ״קידם ואמר שישלם״, כשם ש״שילם״ במשנה התפרש כהכרזה.'],
      ['קושיה','אם שתי הברייתות נשנו יחד, למה באחת כתוב ״אמר״ ובשנייה ״קידם״?'],
      ['בירור','מבררים אצל שוני הברייתות, והם מאשרים ששתי הברייתות אכן נשנו יחד.']
    ],
    em_sugya2:[
      ['שאלה','האם יאוש שלא מדעת, לפני שבעל החפץ גילה את האבדה, נחשב יאוש?'],
      ['מקרה מוסכם','אם יש סימן, כולם מסכימים שאין יאוש: הבעלים עדיין יכול לבקש את החפץ באמצעות הסימן.'],
      ['מחלוקת','בחפץ בלי סימן, אביי קובע שאין יאוש בשעת המציאה, ואילו רבא רואה יאוש כבר אז.']
    ]
  };
  var flowCards = [], flowOrder = [], flowSolved = false;
  function flowPlainText(value){
    return String(value || '').replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
  }
  function flowCardsFor(sugya){
    if(FLOW_MODELS[sugya.id]){
      return FLOW_MODELS[sugya.id].map(function(card){ return {role:card[0], text:card[1]}; });
    }
    var seen = new Set();
    var steps = sugya.steps.filter(function(step){
      var text = step.text || '';
      if(!text || seen.has(text)) return false;
      seen.add(text);
      return true;
    });
    var count = Math.min(4, steps.length);
    return Array.from({length:count}, function(_, i){
      var step = steps[count === 1 ? 0 : Math.round(i * (steps.length-1) / (count-1))];
      return {role:i === 0 ? 'פתיחת הקטע' : i === count-1 ? 'סוף הקטע' : 'המשך הדיון',
        quote:flowPlainText(step.text), text:flowPlainText(step.choices[step.correct] || step.explain)};
    });
  }
  function startSugyaFlow(sugya){
    saveSugyaBookmark('flow');
    flowCards = flowCardsFor(sugya);
    if(flowCards.length < 2){ finishSugya(); return; }
    flowOrder = shuffleArr(flowCards.slice());
    if(flowOrder.every(function(card,i){ return card === flowCards[i]; })) flowOrder.push(flowOrder.shift());
    flowSolved = false;
    var unit = activeUnits().find(function(u){ return u.id === sugya.id; });
    document.getElementById('sugyaFlowTitle').textContent = unit ? 'סדרו את המהלך: '+unit.title : 'סדרו את מהלך הסוגיה';
    document.getElementById('sugyaFlowFeedback').hidden = true;
    renderSugyaFlow();
    show('sugya-flow');
    document.querySelector('#sugyaFlowList button:not(:disabled)').focus({preventScroll:true});
  }
  function renderSugyaFlow(){
    var list = document.getElementById('sugyaFlowList');
    list.replaceChildren();
    flowOrder.forEach(function(card, i){
      var row = document.createElement('li');
      if(flowSolved){
        var label = document.createElement('b'); label.textContent = card.role+': ';
        row.appendChild(label);
      }
      if(card.quote){
        var quote = document.createElement('div'); quote.textContent = displayText(card.quote);
        row.appendChild(quote);
      }
      row.append(card.text);
      if(!flowSolved){
        var controls = document.createElement('div'); controls.className = 'flow-controls';
        [-1,1].forEach(function(delta){
          var to = i+delta;
          var button = document.createElement('button');
          button.className = 'btn btn-ghost btn-small'; button.type = 'button';
          button.textContent = delta < 0 ? '↑ למעלה' : '↓ למטה';
          button.setAttribute('aria-label', 'הזזת כרטיס '+(i+1)+(delta < 0 ? ' למעלה' : ' למטה'));
          button.disabled = to < 0 || to >= flowOrder.length;
          button.addEventListener('click', function(){
            flowOrder[i] = flowOrder[to];
            flowOrder[to] = card;
            document.getElementById('sugyaFlowFeedback').hidden = true;
            renderSugyaFlow();
            var buttons = list.children[to].querySelectorAll('button');
            var target = buttons[delta < 0 ? 0 : 1];
            (target.disabled ? buttons[delta < 0 ? 1 : 0] : target).focus();
          });
          controls.appendChild(button);
        });
        row.appendChild(controls);
      }
      list.appendChild(row);
    });
    document.getElementById('btnFlowCheck').hidden = flowSolved;
    document.getElementById('btnFlowReveal').hidden = flowSolved;
    document.getElementById('btnFlowContinue').hidden = !flowSolved;
  }
  function finishSugyaFlow(reveal){
    var correct = flowOrder.every(function(card,i){ return card === flowCards[i]; });
    var feedback = document.getElementById('sugyaFlowFeedback');
    feedback.hidden = false;
    feedback.className = 'banner '+(correct ? 'great' : reveal ? 'good' : 'retry');
    feedback.textContent = correct ? '✓ מצוין! זה הסדר שבו הסוגיה התקדמה.' : reveal ? 'זה הסדר הנכון. שימו לב איך שלב אחד מוביל לבא אחריו.' : 'עוד לא. חפשו קודם את הפתיחה, ואז בדקו מה חייב לבוא לפניה או אחריה.';
    if(correct || reveal){
      flowSolved = true;
      flowOrder = flowCards.slice();
      renderSugyaFlow();
      document.getElementById('btnFlowContinue').focus();
    }
  }
  document.getElementById('btnFlowCheck').addEventListener('click', function(){ finishSugyaFlow(false); });
  document.getElementById('btnFlowReveal').addEventListener('click', function(){ finishSugyaFlow(true); });
  document.getElementById('btnFlowContinue').addEventListener('click', function(){ if(flowSolved && currentView === 'sugya-flow') finishSugya(); });

  // ---------- full daf (Vilna-style page: Gemara + Rashi + Tosafot, loaded live from Sefaria) ----------
  var dfReturnTo = 'home', dfKey = 0, dfHighlightText = '', dfCache = new Map();
  function dfRef(key){ return 'Bava_Metzia.' + Math.floor(key/2) + (key%2 ? 'b' : 'a'); }
  function dfClean(html){ return String(html||'').replace(/<br\s*\/?>/gi,' ').replace(/<(?!\/?(?:b|strong)\b)[^>]+>/g,''); }
  function dfLoad(key){
    if(dfCache.has(key)) return dfCache.get(key);
    function get(ref){
      return fetch('https://www.sefaria.org/api/texts/' + ref + '?context=0&commentary=0&pad=0&lang=he').then(function(r){
        if(!r.ok) throw new Error('http ' + r.status);
        return r.json();
      });
    }
    var ref = dfRef(key);
    var p = Promise.all([get(ref), get('Rashi_on_' + ref).catch(function(){ return {he:[]}; }), get('Tosafot_on_' + ref).catch(function(){ return {he:[]}; })]).then(function(res){
      return {gemara:res[0].he || [], rashi:res[1].he || [], tosafot:res[2].he || []};
    });
    p.catch(function(){ dfCache.delete(key); });
    dfCache.set(key, p);
    return p;
  }
  function dfWords(t){ return stripNikud(String(t||'').replace(/<[^>]+>/g,' ')).replace(/[^\u05d0-\u05ea\s]/g,' ').split(/\s+/).filter(function(w){ return w.length > 1; }); }
  function dfBestSegment(segments, target){
    var tw = dfWords(target); if(!tw.length) return -1;
    var set = {}; tw.forEach(function(w){ set[w] = 1; });
    var best = -1, bestScore = 0.25;
    segments.forEach(function(seg, i){
      var sw = dfWords(Array.isArray(seg) ? seg.join(' ') : seg); if(!sw.length) return;
      var hit = sw.filter(function(w){ return set[w]; }).length;
      var score = hit / Math.max(sw.length, 1);
      if(score > bestScore){ bestScore = score; best = i; }
    });
    return best;
  }
  function dfFill(box, items, hlIndex){
    box.replaceChildren();
    items.forEach(function(item, i){
      var list = Array.isArray(item) ? item : [item];
      list.forEach(function(txt){
        if(!txt) return;
        var p = document.createElement('p'); p.className = 'daf-full-seg' + (i === hlIndex ? ' is-here' : '');
        p.innerHTML = dfClean(txt);
        box.appendChild(p);
      });
    });
  }
  function dfRender(){
    var msg = document.getElementById('dafFullMsg'), body = document.getElementById('dafFullBody');
    document.getElementById('dafFullTitle').textContent = 'הדף המלא · ' + dafCitation(dfKey);
    document.getElementById('dafFullSefaria').href = 'https://www.sefaria.org/' + dfRef(dfKey) + '?lang=he';
    document.getElementById('btnDafFullPrev').disabled = dfKey <= 4;
    msg.hidden = false; msg.className = 'banner good'; msg.textContent = 'טוענים את הדף…'; body.hidden = true;
    var key = dfKey;
    dfLoad(key).then(function(d){
      if(key !== dfKey || currentView !== 'daf-full') return;
      var hl = dfHighlightText ? dfBestSegment(d.gemara, dfHighlightText) : -1;
      dfFill(document.getElementById('dafFullGemara'), d.gemara, hl);
      dfFill(document.getElementById('dafFullRashi'), d.rashi, hl);
      dfFill(document.getElementById('dafFullTosafot'), d.tosafot, -1);
      msg.hidden = true; body.hidden = false;
      var here = document.querySelector('#dafFullGemara .is-here');
      if(here) setTimeout(function(){ here.scrollIntoView({block:'center'}); }, 50);
    }).catch(function(){
      if(key !== dfKey) return;
      msg.className = 'banner retry'; msg.textContent = 'לא הצלחנו לטעון את הדף (צריך חיבור לאינטרנט). אפשר לנסות שוב, או לפתוח אותו ישירות בספריא בכפתור שלמטה.';
    });
  }
  function openFullDaf(key, highlight, returnTo){
    if(!key || key < 4) return;
    dfKey = key; dfHighlightText = highlight || ''; dfReturnTo = returnTo;
    show('daf-full');
    dfRender();
  }
  function stepFolioKey(sugya, step){
    var folios = foliosInSource(sugya['source' + step.source] || sugya.source33b || '');
    return folios[0] || 0;
  }
  document.getElementById('btnSugyaDaf').addEventListener('click', function(){
    if(!currentSugya) return;
    var step = currentSugya.steps[sugyaIdx];
    openFullDaf(stepFolioKey(currentSugya, step), step.text, 'sugya');
  });
  document.getElementById('btnLessonDaf').addEventListener('click', function(){
    if(!currentLine) return;
    var folios = foliosInSource(currentLine.source || '');
    var key = folios[0] || (activeChapterId === 'hamafkid' ? 67 : 0);
    openFullDaf(key, currentLine.text, 'lesson');
  });
  document.getElementById('btnDafFullBack').addEventListener('click', function(){ show(dfReturnTo); });
  document.getElementById('btnDafFullPrev').addEventListener('click', function(){ if(dfKey > 4){ dfKey--; dfHighlightText = ''; dfRender(); } });
  document.getElementById('btnDafFullNext').addEventListener('click', function(){ if(dfKey < 238){ dfKey++; dfHighlightText = ''; dfRender(); } });

  // ---------- daf map ----------
  var dafReturnTo = 'home', dafIndex = 0, dafPages = [];
  var dafCache = new Map();
  function unitStudied(id){ return !!(progress[id] && progress[id].mastered && !progress[id].skipped); }
  function chapterTextUnits(){
    var textUnits = new Set(activeChapter().textUnits);
    return activeUnits().filter(function(u){ return !u.locked && textUnits.has(u.id); });
  }
  function chapterStudyText(){
    var units = chapterTextUnits();
    return units.filter(function(u){ return unitStudied(u.id); }).length+' מתוך '+units.length+' קטעי לימוד הושלמו';
  }
  function foliosInSource(source){
    if(!source) return [];
    var numbers = 'אבגדהוזחטיכלמנסעפצקרשת';
    var values = [1,2,3,4,5,6,7,8,9,10,20,30,40,50,60,70,80,90,100,200,300,400];
    var pattern = /(?:([א-ת׳״"']+|\d+)\s+)?ע[״"']([אב])/g;
    var text = stripNikud(source).split(/,?\s+ד[״"']ה/)[0].replace(/(^|[\s,])דף\s+/g,'$1');
    var match, number, folios = [];
    while((match = pattern.exec(text))){
      if(match[1]){
        var raw = match[1].replace(/[׳״"']/g,'');
        number = /^\d+$/.test(raw) ? Number(raw) : raw.split('').reduce(function(sum, c){ return sum+(values[numbers.indexOf(c)] || 0); }, 0);
      }
      if(number >= 2 && number <= 119) folios.push(number*2+(match[2] === 'ב' ? 1 : 0));
    }
    if(folios.length === 2 && folios[1] > folios[0]+1){
      var ends = folios;
      folios = Array.from({length:ends[1]-ends[0]+1}, function(_,i){ return ends[0]+i; });
    }
    return folios;
  }
  function dafCitation(key){
    if(!key) return 'קטעים ללא ציון עמוד';
    var value = Math.floor(key/2), hebrew = '';
    var letters = [[100,'ק'],[90,'צ'],[80,'פ'],[70,'ע'],[60,'ס'],[50,'נ'],[40,'מ'],[30,'ל'],[20,'כ'],[10,'י'],[9,'ט'],[8,'ח'],[7,'ז'],[6,'ו'],[5,'ה'],[4,'ד'],[3,'ג'],[2,'ב'],[1,'א']];
    letters.forEach(function(pair){
      while(value >= pair[0]){
        if(value === 15 || value === 16){ hebrew += value === 15 ? 'טו' : 'טז'; value = 0; }
        else { hebrew += pair[1]; value -= pair[0]; }
      }
    });
    hebrew = hebrew.length === 1 ? hebrew+'׳' : hebrew.slice(0,-1)+'״'+hebrew.slice(-1);
    return 'דף '+hebrew+' ע״'+(key%2 ? 'ב' : 'א');
  }
  function chapterDafPages(){
    if(dafCache.has(activeChapterId)) return dafCache.get(activeChapterId);
    var pages = new Map();
    function page(key){
      if(!pages.has(key)) pages.set(key, {key:key, main:[], rashi:[]});
      return pages.get(key);
    }
    activeUnits().forEach(function(u, idx){
      if(u.locked) return;
      var mishna = mishnaById.get(u.id), sugya = SUGYA_BY_ID[u.id];
      if(mishna){
        var folios = foliosInSource(mishna.source);
        if(!folios.length && activeChapterId === 'hamafkid') folios = [67];
        (folios.length ? folios : [0]).forEach(function(key){
          page(key).main.push({unit:u, idx:idx, text:mishna.text});
        });
      }
      if(!sugya) return;
      var excerpts = new Map();
      sugya.steps.forEach(function(step){
        if(/^Steinsaltz/i.test(step.source)) return;
        var folios = foliosInSource(sugya['source'+step.source] || sugya.source);
        (folios.length ? folios : [0]).forEach(function(key){
          if(!excerpts.has(key)) excerpts.set(key, step.text);
        });
      });
      excerpts.forEach(function(text,key){ page(key).main.push({unit:u, idx:idx, text:text}); });
      if(sugya.rashi && sugya.rashi.text){
        var rashiFolios = foliosInSource(sugya.rashi.source);
        (rashiFolios.length ? rashiFolios : Array.from(excerpts.keys()).slice(0,1)).forEach(function(key){
          page(key).rashi.push({unit:u, idx:idx, text:sugya.rashi.text});
        });
      }
    });
    var result = Array.from(pages.values()).sort(function(a,b){ return (a.key || Infinity) - (b.key || Infinity); });
    dafCache.set(activeChapterId, result);
    return result;
  }
  function renderDafPage(){
    var folio = dafPages[dafIndex];
    document.getElementById('dafSelect').selectedIndex = dafIndex;
    document.getElementById('dafFolio').textContent = dafCitation(folio.key);
    document.getElementById('btnDafPrev').disabled = dafIndex === 0;
    document.getElementById('btnDafNext').disabled = dafIndex === dafPages.length-1;
    document.getElementById('dafSpread').dataset.side = folio.key%2 ? 'b' : 'a';
    var link = document.getElementById('dafFullLink');
    link.hidden = !folio.key;
    link.href = 'https://www.sefaria.org/Bava_Metzia.'+Math.floor(folio.key/2)+(folio.key%2 ? 'b' : 'a')+'?lang=he';
    function renderColumn(id, entries, emptyText, canOpen){
      var column = document.getElementById(id); column.replaceChildren();
      if(!entries.length){ column.textContent = emptyText; return; }
      entries.forEach(function(entry){
        var opened = isUnlocked(entry.idx);
        var studied = unitStudied(entry.unit.id);
        var skipped = progress[entry.unit.id] && progress[entry.unit.id].skipped;
        var content = document.createElement(opened && canOpen ? 'button' : 'div');
        content.className = 'daf-strip';
        content.dataset.state = studied ? 'done' : opened && !skipped ? 'open' : 'later';
        var text = flowPlainText(entry.text);
        content.textContent = displayText(text.length > 150 ? text.slice(0,150).replace(/\s+\S*$/, '')+'…' : text);
        var status = document.createElement('small');
        status.textContent = studied ? '✓ נלמד' : skipped ? 'דולג · אפשר לחזור' : opened ? 'פתוח ללימוד' : 'עוד לא נפתח';
        if(opened && canOpen){
          content.type = 'button';
          content.setAttribute('aria-label', entry.unit.title+' — '+status.textContent);
          content.addEventListener('click', function(){ openUnit(entry.unit.id); });
        }
        content.appendChild(status);
        column.appendChild(content);
      });
    }
    renderColumn('dafGemara', folio.main, 'אין קטע משנה או גמרא במסלול בעמוד הזה.', true);
    renderColumn('dafRashi', folio.rashi, 'אין קטע רש״י במסלול בעמוד הזה.', false);
  }
  function openDaf(returnTo){
    dafReturnTo = returnTo;
    dafPages = chapterDafPages();
    if(!dafPages.length) return;
    var units = chapterTextUnits();
    var firstNew = units.find(function(u){ return !unitStudied(u.id) && isUnlocked(activeUnits().indexOf(u)); });
    var target = firstNew || units.filter(function(u){ return unitStudied(u.id); }).pop();
    dafIndex = Math.max(0, dafPages.findIndex(function(p){ return p.main.some(function(entry){ return entry.unit === target; }); }));
    document.getElementById('dafTitle').textContent = 'צורת הדף · פרק '+activeChapter().title;
    document.getElementById('dafProgressLabel').textContent = chapterStudyText();
    var meter = document.getElementById('dafChapterProgress');
    meter.max = units.length || 1;
    meter.value = units.filter(function(u){ return unitStudied(u.id); }).length;
    var select = document.getElementById('dafSelect'); select.replaceChildren();
    dafPages.forEach(function(p){ select.add(new Option(dafCitation(p.key))); });
    renderDafPage();
    show('daf');
  }
  function openDafWithContent(){
    var from = currentView, id = activeChapterId;
    withContent(this,function(){ return loadChapter(id); },function(){ if(activeChapterId === id) openDaf(from); });
  }
  document.getElementById('btnHomeDaf').addEventListener('click',openDafWithContent);
  document.getElementById('btnMapDaf').addEventListener('click',openDafWithContent);
  document.getElementById('btnDafBack').addEventListener('click', function(){ show(dafReturnTo); });
  document.getElementById('btnDafPrev').addEventListener('click', function(){ if(dafIndex > 0){ dafIndex--; renderDafPage(); } });
  document.getElementById('btnDafNext').addEventListener('click', function(){ if(dafIndex < dafPages.length-1){ dafIndex++; renderDafPage(); } });
  document.getElementById('dafSelect').addEventListener('change', function(e){ dafIndex = e.target.selectedIndex; renderDafPage(); });

  // ---------- parent dashboard and local PIN ----------
  var parentUnlocked = false, parentPinMode = 'unlock', parentPinRequest = 0, parentReport = '';
  function readParentPin(){
    try{ return JSON.parse(localStorage.getItem(pKey(PARENT_PIN_KEY)) || 'null'); }catch(e){ return null; }
  }
  function openParentLock(change){
    parentPinMode = change && parentUnlocked ? 'change' : readParentPin() ? 'unlock' : 'setup';
    parentPinRequest++;
    var setting = parentPinMode !== 'unlock';
    var pin = document.getElementById('parentPin'), confirm = document.getElementById('parentPinConfirm');
    document.getElementById('parentPinForm').reset();
    pin.autocomplete = setting ? 'new-password' : 'current-password';
    confirm.required = setting;
    document.getElementById('parentConfirmWrap').hidden = !setting;
    document.getElementById('parentPinMessage').textContent = '';
    document.getElementById('parentLockTitle').textContent = parentPinMode === 'change' ? 'שינוי קוד הורה' : setting ? 'הגדרת קוד להורה / למורה' : 'פתיחת לוח הורה / מורה';
    document.getElementById('parentLockHelp').textContent = setting
      ? 'להורים ולמורים: בחרו קוד שרק אתם יודעים. הקוד משמש לנעילת הלוח בדפדפן הזה בלבד; הוא לא קוד הסנכרון.'
      : 'כדי להציג את ההתקדמות ואת אפשרויות השיתוף והגיבוי, הקלידו את קוד ההורה שהוגדר בדפדפן הזה.';
    var button = document.getElementById('btnParentUnlock');
    button.disabled = false;
    button.textContent = setting ? 'שמירת הקוד ←' : 'פתיחת הלוח ←';
    show('parent-lock');
    pin.focus();
  }
  function clearParentAccess(){
    parentUnlocked = false;
    parentReport = '';
    parentPinRequest++;
    document.getElementById('parentPinForm').reset();
    document.getElementById('parentManualSummary').value = '';
    ['parentDashboardTitle','parentWeekStats','parentWeekSugyas','parentAllSugyas','parentMissed','parentReports','parentHardWords'].forEach(function(id){
      document.getElementById(id).replaceChildren();
    });
    document.getElementById('parentWhatsapp').removeAttribute('href');
  }
  document.getElementById('parentPinForm').addEventListener('submit', async function(e){
    e.preventDefault();
    if(currentView !== 'parent-lock') return;
    var mode = parentPinMode;
    var setting = mode !== 'unlock';
    var pin = document.getElementById('parentPin').value;
    var confirmation = document.getElementById('parentPinConfirm').value;
    var error = document.getElementById('parentPinMessage');
    if(!/^\d{4,8}$/.test(pin)){ error.textContent = 'הקוד צריך לכלול 4 עד 8 ספרות.'; return; }
    if(setting && pin !== confirmation){ error.textContent = 'שני הקודים לא תואמים.'; return; }
    var request = ++parentPinRequest;
    var button = document.getElementById('btnParentUnlock');
    button.disabled = true;
    error.textContent = '';
    try{
      var record = setting ? {salt:Array.from(crypto.getRandomValues(new Uint8Array(16))).map(function(b){ return b.toString(16).padStart(2,'0'); }).join('')} : readParentPin();
      var hash = await sha256hex('parent:'+record.salt+':'+pin);
      if(request !== parentPinRequest || currentView !== 'parent-lock') return;
      if(setting){
        record.hash = hash;
        localStorage.setItem(pKey(PARENT_PIN_KEY), JSON.stringify(record));
      } else if(hash !== record.hash){
        error.textContent = 'הקוד שגוי. נסו שוב.';
        document.getElementById('parentPin').select();
        return;
      }
      e.target.reset();
      parentUnlocked = true;
      renderParentDashboard();
      show('parent-dashboard');
      loadReviewContent(true).then(function(){
        if(parentUnlocked && currentView === 'parent-dashboard') renderParentDashboard();
      }).catch(function(){
        if(parentUnlocked && currentView === 'parent-dashboard') contentNotice('חלק מהמילים לא נטענו. התחברו לאינטרנט כדי להציג את כולן.');
      });
    }catch(err){
      if(request === parentPinRequest) error.textContent = 'אי אפשר לבדוק או לשמור קוד בדפדפן הזה.';
    } finally {
      if(request === parentPinRequest) button.disabled = false;
    }
  });
  document.getElementById('btnParentDashboard').addEventListener('click', function(){ openParentLock(false); });
  document.getElementById('btnParentCancel').addEventListener('click', function(){
    parentPinRequest++;
    document.getElementById('parentPinForm').reset();
    if(parentUnlocked){ show('parent-dashboard'); } else { show('home'); }
  });
  document.getElementById('btnParentChangePin').addEventListener('click', function(){ if(parentUnlocked) openParentLock(true); });
  document.getElementById('btnParentClose').addEventListener('click', function(){ show('home'); });

  function trickyWordsForParent(){
    var missed = getMissedWordsLog(), counts = new Map();
    Object.keys(missed).forEach(function(id){
      new Set(missed[id]).forEach(function(term){ counts.set(term, (counts.get(term) || 0)+1); });
    });
    Object.keys(srsState).forEach(function(term){
      var repeats = srsState[term].misses || 0;
      if(repeats) counts.set(term, (counts.get(term) || 0)+repeats);
    });
    var unique = new Map();
    DICTIONARY.forEach(function(word){
      if(counts.has(word.term) && (!unique.has(word.term) || unitStudied(word.sugya))) unique.set(word.term, word);
    });
    return Array.from(unique.values()).sort(function(a,b){ return counts.get(b.term)-counts.get(a.term) || a.term.localeCompare(b.term,'he'); }).slice(0,8);
  }
  function formatReportDay(day){
    return day.split('-').reverse().map(Number).join('.');
  }
  function renderParentList(id, items, empty){
    var list = document.getElementById(id); list.replaceChildren();
    (items.length ? items : [empty]).forEach(function(text){
      var li = document.createElement('li'); li.textContent = text; list.appendChild(li);
    });
  }
  function tbParentUnitTitle(sid){
    var ch = tbChapterOfSugya(sid), u = ch && ch.units.filter(function(x){ return x.id === sid; })[0];
    return ch && u ? ch.title + ' · ' + u.title : sid;
  }
  function renderParentDashboard(){
    if(!parentUnlocked) return;
    var end = todayStr(), start = dateStr(addDays(new Date(), -6));
    var days = new Set(meta.activeDatesLog.filter(function(date){ return date >= start && date <= end; })).size;
    var completed = [];
    CHAPTERS.forEach(function(ch){
      ch.units.forEach(function(u){
        if(catalogSugyas.has(u.id) && unitStudied(u.id)){
          var p = progress[u.id];
          completed.push({title:ch.title+' · '+u.title+' — ⭐ '+(p.stars || 0), date:p.completedOn || ''});
        }
      });
    });
    completed.sort(function(a,b){ return b.date.localeCompare(a.date); });
    var recent = completed.filter(function(item){ return item.date >= start && item.date <= end; });
    var words = trickyWordsForParent();
    var hardWords = words.map(function(word){ return displayText(word.term)+' — '+flowPlainText(word.meaning); });
    var title = 'ההתקדמות של '+activeProfile().name;
    var stats = days+' מתוך 7 ימי לימוד ('+formatReportDay(start)+' עד '+formatReportDay(end)+') · 🔥 רצף של '+meta.streak+' ימים';
    document.getElementById('parentDashboardTitle').textContent = title;
    document.getElementById('parentWeekStats').textContent = stats;
    renderParentList('parentWeekSugyas', recent.map(function(item){ return item.title+' · '+formatReportDay(item.date); }), 'אין סוגיות חדשות עם תאריך סיום בשבוע הזה. סוגיות שנלמדו לפני עדכון הלוח מופיעות ברשימה המלאה.');
    renderParentList('parentAllSugyas', completed.map(function(item){ return item.title; }), 'עדיין לא הושלמו סוגיות.');
    var missed = tbMissIds().slice(0, 6).map(function(id){
      var p = tbRsrsParse(id), e = tbMissLoad()[id];
      return tbParentUnitTitle(p.sid) + ' — שלב ' + (p.idx + 1) + (e.q ? ' — ״' + e.q + '״' : '') + ' (' + e.n + (e.n === 1 ? ' טעות' : ' טעויות') + ')';
    });
    renderParentList('parentMissed', missed, 'אין כרגע שאלות שהילד/ה נתקע/ה בהן. 🎉');
    var reports = loadReports();
    renderParentList('parentReports', reports.slice(-8).reverse().map(function(r){
      var p = tbRsrsParse(r.id);
      return (p ? tbParentUnitTitle(p.sid) + ' — שלב ' + (p.idx + 1) : r.id) + ' — ' + r.kind + (r.note ? ': ' + r.note : '') + (r.q ? ' (שאלה: ״' + r.q + '״)' : '');
    }), 'אין דיווחים. בכל שלב בסוגיה יש כפתור ״🚩 דווח על טעות״.');
    document.getElementById('parentReportsMsg').textContent = reports.length > 8 ? 'מוצגים 8 האחרונים מתוך ' + reports.length + '. ההעתקה כוללת את כולם.' : '';
    renderParentList('parentHardWords', hardWords, 'עדיין אין מספיק נתונים מהתרגומים ומהכרטיסיות.');
    parentReport = ['סיכום לימוד שבועי: '+activeProfile().name, stats, 'סוגיות שהושלמו השבוע: '+recent.length]
      .concat(recent.slice(0,10).map(function(item){ return '• '+item.title; }))
      .concat(recent.length > 10 ? ['ועוד '+(recent.length-10)+' סוגיות'] : [])
      .concat([missed.length ? 'סוגיות שכדאי לחזור עליהן: '+missed.slice(0,4).join('; ') : 'אין שאלות שנתקעו בהן.'])
      .concat([hardWords.length ? 'מילים שכדאי לחזק: '+hardWords.slice(0,5).join('; ') : 'עדיין לא זוהו מילים לחיזוק.']).join('\n');
    document.getElementById('parentWhatsapp').href = 'https://wa.me/?text='+encodeURIComponent(parentReport);
    document.getElementById('parentManualSummary').hidden = true;
    document.getElementById('parentManualLabel').hidden = true;
    document.getElementById('parentShareMessage').textContent = '';
    document.getElementById('backupMessage').textContent = '';
    document.getElementById('btnParentQuiz').disabled = learnedTermIndex().length < 4;
  }
  document.getElementById('btnParentReportsCopy').addEventListener('click', async function(){
    if(!parentUnlocked) return;
    var list = loadReports(), msg = document.getElementById('parentReportsMsg');
    if(!list.length){ msg.textContent = 'אין דיווחים להעתקה.'; return; }
    var text = 'דיווחים על טעויות בתוכן — לימוד הגמרא\n' + list.map(function(r){ return '• ' + r.id + ' | ' + r.kind + (r.note ? ' | ' + r.note : '') + (r.q ? ' | שאלה: ' + r.q : '') + ' | ' + r.date; }).join('\n');
    try{ await navigator.clipboard.writeText(text); msg.textContent = 'הדיווחים הועתקו.'; }
    catch(e){ var manual = document.getElementById('parentManualSummary'); manual.value = text; manual.hidden = false; document.getElementById('parentManualLabel').hidden = false; msg.textContent = 'ההעתקה האוטומטית לא זמינה — העתיקו ידנית מהתיבה שלמטה.'; }
  });
  document.getElementById('btnParentReportsClear').addEventListener('click', function(){
    if(!parentUnlocked) return;
    if(!loadReports().length) return;
    if(!confirm('למחוק את כל הדיווחים? אי אפשר לשחזר.')) return;
    saveReports([]); renderParentDashboard();
  });
  document.getElementById('btnParentCopy').addEventListener('click', async function(){
    if(!parentUnlocked) return;
    var report = parentReport;
    var message = document.getElementById('parentShareMessage');
    try{
      await navigator.clipboard.writeText(report);
      if(parentUnlocked && currentView === 'parent-dashboard') message.textContent = 'הסיכום הועתק.';
    }catch(e){
      if(!parentUnlocked || currentView !== 'parent-dashboard') return;
      var manual = document.getElementById('parentManualSummary');
      manual.value = report;
      manual.hidden = false;
      document.getElementById('parentManualLabel').hidden = false;
      manual.focus(); manual.select();
      message.textContent = 'העתקה אוטומטית לא זמינה בדפדפן הזה.';
    }
  });

  // ---------- portable profile backup ----------
  var BACKUP_FORMAT = 'limud-hagemara-profile';
  function backupObject(value){ return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function backupText(value){ return typeof value === 'string'; }
  function backupFlag(value){ return typeof value === 'boolean'; }
  function backupNumber(value, max){ return Number.isSafeInteger(value) && value >= 0 && (max === undefined || value <= max); }
  function backupDate(value){
    if(!backupText(value) || !/^(19\d\d|20\d\d|21\d\d)-\d\d-\d\d$/.test(value)) return false;
    var date = new Date(value+'T00:00:00');
    return !isNaN(date.getTime()) && dateStr(date) === value;
  }
  function backupList(value, valid){ return Array.isArray(value) && value.every(valid); }
  function backupMap(value, valid){
    return backupObject(value) && Object.keys(value).every(function(k){
      return k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && valid(value[k],k);
    });
  }
  function backupOptionalNumbers(value, keys){ return keys.every(function(k){ return value[k] === undefined || backupNumber(value[k]); }); }
  function backupMeta(value){
    if(!backupObject(value) || Object.hasOwn(value,'__proto__')) return false;
    var m = Object.assign(defaultMeta(), value);
    var cosmetics = SHOP_GROUPS.slice(1).flatMap(function(g){ return g.items.map(function(i){ return i.id; }); });
    return backupOptionalNumbers(m, ['coins','streak']) && backupFlag(m.creditedToday) &&
      backupNumber(m.streakFreezes, MAX_FREEZES) && backupNumber(m.gapPaidDays,3) &&
      (m.adaptiveLevel === null || (Number.isFinite(m.adaptiveLevel) && m.adaptiveLevel >= 0 && m.adaptiveLevel <= 100)) &&
      ['lastActiveDate','dailyChallengeDate','gapCheckDate','lastWeeklySummaryDate'].every(function(k){ return m[k] == null || backupDate(m[k]); }) &&
      backupMap(m.badges, backupFlag) && backupList(m.activeDatesLog, backupDate) &&
      backupList(m.shopOwned, function(id){ return !!id && cosmetics.includes(id); }) &&
      SHOP_GROUPS.slice(1).every(function(g){
        return m[g.slot] === '' || (m.shopOwned.includes(m[g.slot]) && g.items.some(function(i){ return i.id === m[g.slot]; }));
      });
  }
  var BACKUP_KEYS = {
    gemaraProgressV1:function(v){
      return backupMap(v, function(p,id){
        return /^[A-Za-z0-9_]+$/.test(id) && backupObject(p) && !Object.hasOwn(p,'__proto__') &&
          backupFlag(p.mastered) && backupNumber(p.stars,3) &&
          (p.bestScore === undefined || (Number.isFinite(p.bestScore) && p.bestScore >= 0 && p.bestScore <= 1)) &&
          (p.skipped === undefined || backupFlag(p.skipped)) && (p.completedOn === undefined || backupDate(p.completedOn)) &&
          backupOptionalNumbers(p, ['attempts']);
      });
    },
    gemaraMetaV1:backupMeta,
    gemaraSrsV1:function(v){
      return backupMap(v, function(card){
        return backupObject(card) && backupNumber(card.box, SRS_INTERVALS.length-1) && backupDate(card.dueDate) && backupOptionalNumbers(card,['misses']);
      });
    },
    gemaraRoleSrsV1:function(v){
      return backupMap(v, function(e,id){
        return /^[A-Za-z0-9_]+#\d+$/.test(id) && backupObject(e) && backupNumber(e.box, 4) && e.box >= 1 && backupDate(e.dueDate);
      });
    },
    gemaraMissLogV1:function(v){
      return backupMap(v, function(e,id){
        return /^[A-Za-z0-9_]+#\d+$/.test(id) && backupObject(e) && backupNumber(e.n, 99) && backupDate(e.last) && (e.q === undefined || (typeof e.q === 'string' && e.q.length <= 200));
      });
    },
    gemaraMiniStarsV1:function(v){
      return backupMap(v, function(n,id){ return /^[dw]:[A-Za-z0-9_]+$/.test(id) && backupNumber(n, 3); });
    },
    gemaraLastRecap:function(v){ return backupObject(v) && backupText(v.title) && backupText(v.text); },
    gemaraSeenTips:function(v){ return backupMap(v, backupFlag); },
    gemaraMissedWordsLog:function(v){ return backupMap(v, function(words){ return backupList(words, backupText); }); },
    gemaraReportsV1:function(v){
      return backupList(v, function(e){
        return backupObject(e) && /^[A-Za-z0-9_]+#\d+$/.test(e.id) && backupText(e.kind) && typeof e.note === 'string' && e.note.length <= 500 &&
          typeof e.q === 'string' && backupDate(e.date);
      });
    },
    gemaraNotebookV1:function(v){
      return backupList(v, function(entry){
        return backupObject(entry) && backupText(entry.sugyaId) && backupText(entry.title) && backupText(entry.text) && backupDate(entry.date);
      });
    },
    gemaraRulesSeen:null, gemaraRashiPrimerSeen:null, gemaraWhySeen:null,
    gemaraNikud:null, gemaraDifficulty:null, gemaraSpeechRate:null, gemaraCertName:null, gemaraActiveChapter:null
  };
  function backupSnapshot(){
    var keys = {};
    Object.keys(BACKUP_KEYS).forEach(function(base){
      var value = localStorage.getItem(pKey(base));
      if(value !== null) keys[base] = value;
    });
    return keys;
  }
  function validateBackup(data){
    if(!backupObject(data) || data.format !== BACKUP_FORMAT || data.version !== 1 ||
       !backupObject(data.profile) || !backupText(data.profile.name) || !backupObject(data.keys)) return false;
    var values = data.keys;
    var keys = Object.keys(values);
    return keys.length > 0 && keys.every(function(base){
      return validBackupValue(base,values[base]);
    });
  }
  function validBackupValue(base,raw){
    if(!Object.hasOwn(BACKUP_KEYS,base) || !backupText(raw)) return false;
    var validate = BACKUP_KEYS[base];
    if(validate){ try{ return validate(JSON.parse(raw)); }catch(e){ return false; } }
    if(base === 'gemaraNikud') return raw === 'on' || raw === 'off';
    if(base === 'gemaraDifficulty') return raw === 'beginner' || raw === 'advanced';
    if(base === 'gemaraSpeechRate') return Object.hasOwn(speechRates,raw);
    if(base === 'gemaraActiveChapter') return CHAPTERS.some(function(ch){ return ch.id === raw; });
    return base === 'gemaraCertName' || raw === '1';
  }
  function writeBackupKeys(keys){
    Object.keys(BACKUP_KEYS).forEach(function(base){
      if(Object.hasOwn(keys,base)) localStorage.setItem(pKey(base),keys[base]);
      else localStorage.removeItem(pKey(base));
    });
  }
  function restoreBackup(keys){
    var before = backupSnapshot();
    suppressCloudPush = true;
    try{
      writeBackupKeys(keys);
      if(cloudProfile()) localStorage.setItem(pKey(RESTORE_PENDING_KEY), String(Date.now()));
    }catch(e){
      writeBackupKeys(before);
      throw e;
    } finally {
      suppressCloudPush = false;
    }
    clearStudyBookmark();
    try{
      sessionStorage.setItem(WELCOME_RESOLVED_KEY, '1');
      sessionStorage.setItem(RESTORE_NOTICE_KEY, ACTIVE_PROFILE_ID);
    }catch(e){}
    location.reload();
  }
  document.getElementById('btnBackupExport').addEventListener('click', function(){
    if(!parentUnlocked) return;
    var message = document.getElementById('backupMessage');
    try{
      var exportData = {format:BACKUP_FORMAT, version:1, exportedAt:new Date().toISOString(), profile:{name:activeProfile().name}, keys:backupSnapshot()};
      var file = new Blob([JSON.stringify(exportData,null,2)], {type:'application/json'});
      var url = URL.createObjectURL(file);
      var link = document.createElement('a'); link.href = url; link.download = 'limud-hagemara-'+todayStr()+'.json';
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(function(){ URL.revokeObjectURL(url); }, 10000);
      message.textContent = 'קובץ הגיבוי מוכן להורדה.';
    }catch(e){ message.textContent = 'יצירת קובץ הגיבוי נכשלה.'; }
  });
  document.getElementById('btnBackupImport').addEventListener('click', function(){
    if(parentUnlocked) document.getElementById('backupFile').click();
  });
  document.getElementById('backupFile').addEventListener('change', async function(e){
    var file = e.target.files[0]; e.target.value = '';
    if(!parentUnlocked || !file) return;
    var message = document.getElementById('backupMessage');
    if(file.size > 8*1024*1024){ message.textContent = 'קובץ הגיבוי גדול מדי.'; return; }
    var data;
    try{ data = JSON.parse(await file.text()); }catch(err){}
    if(!parentUnlocked || currentView !== 'parent-dashboard') return;
    if(!validateBackup(data)){ message.textContent = 'הקובץ אינו גיבוי לימוד גמרא תקין או שהגרסה אינה נתמכת. הנתונים לא שונו.'; return; }
    if(!window.confirm('להחליף את נתוני '+activeProfile().name+' בנתונים מקובץ הגיבוי של '+data.profile.name+'? הפעולה תחליף גם את הנתונים המסונכרנים, אם יש חיבור לענן.')){
      message.textContent = 'השחזור בוטל. הנתונים לא שונו.';
      return;
    }
    try{ restoreBackup(data.keys); }catch(err){
      message.textContent = 'השחזור נכשל. בדקו שיש מקום אחסון פנוי בדפדפן ונסו שוב.';
    }
  });

  // ---------- installation and offline downloads ----------
  function initOffline(){
    if(!('serviceWorker' in navigator)) return;
    var refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', function(){
      if(refreshing) return;
      refreshing = true;
      location.reload();
    });
    var action = document.getElementById('btnSaveOffline');
    var install = document.getElementById('btnInstallApp');
    var status = document.getElementById('offlineStatus');
    var paths = CHAPTERS.map(function(ch){ return 'content/'+ch.id+'.json'; }).concat('content/aramaic.json');
    var prompt;
    function report(text){
      status.hidden = !text;
      status.textContent = text || '';
    }
    function workerRequest(worker,type){
      var channel = new MessageChannel();
      channel.port1.onmessage = function(event){
        var info = event.data;
        if(info.error) report('לא הצלחנו להוריד את כל התוכן. פרקים שכבר נשמרו נשארו זמינים.');
        else if(info.done && info.count === paths.length){
          report('✓ כל הפרקים והמילון זמינים ללימוד בלי אינטרנט במכשיר הזה.');
          action.textContent = 'כל הפרקים שמורים אופליין ✓';
        } else if(type === 'CACHE_CURRICULUM'){
          report('מוריד תוכן ללימוד אופליין… '+info.count+' מתוך '+info.total);
        }
        if(info.done){ channel.port1.close(); action.disabled = false; }
      };
      worker.postMessage({type:type,paths:paths},[channel.port2]);
    }
    window.addEventListener('beforeinstallprompt',function(event){
      event.preventDefault();
      prompt = event;
      install.hidden = false;
    });
    window.addEventListener('appinstalled',function(){ prompt = null; install.hidden = true; });
    navigator.serviceWorker.register(new URL('./sw.js',import.meta.url),{updateViaCache:'none'}).then(function(){
      return navigator.serviceWorker.ready;
    }).then(function(registration){
      var worker = registration.active;
      document.getElementById('pwaActions').hidden = false;
      install.hidden = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      workerRequest(worker,'CHECK_CURRICULUM');
      action.addEventListener('click',function(){
        if(!navigator.onLine){ report('כדי להוריד פרקים נוספים צריך להתחבר לאינטרנט.'); return; }
        action.disabled = true;
        report('מוריד תוכן ללימוד אופליין…');
        workerRequest(registration.active,'CACHE_CURRICULUM');
      });
    }).catch(function(){ report('שמירה אופליין לא זמינה בדפדפן הזה.'); });
    install.addEventListener('click',async function(){
      if(prompt){
        var deferred = prompt; prompt = null;
        await deferred.prompt();
      } else {
        report('בחרו בתפריט הדפדפן „התקנת אפליקציה” או „הוספה למסך הבית”. ב־Safari חפשו בתפריט השיתוף.');
      }
    });
  }

  // ---------- nav ----------
  document.getElementById('btnStart').addEventListener('click', function(){
    var id = activeChapterId;
    if(!currentStudyTarget()){ show('map'); return; }
    withContent(this,function(){ return loadChapter(id); },function(){
      var target = currentStudyTarget();
      if(id === activeChapterId && target) openUnit(target.unit.id,target.saved);
    });
  });
  document.getElementById('btnOpenMap').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnMapHome').addEventListener('click', function(){ show('home'); });
  function refreshAdminOpenButton(){
    try{ refreshAdminNav(); }catch(e){}
    var n = document.getElementById('adminOpenNote'), b = document.getElementById('btnAdminOpenAll');
    var dev = adminDeviceOn(), prof = adminProfileOn();
    if(n) n.hidden = !(dev || prof);
    var nt = document.getElementById('adminOpenNoteText');
    if(nt) nt.textContent = dev ? '🔓 מצב מנהל פעיל בדפדפן הזה: כל הסוגיות פתוחות לכל המשתמשים. ההתקדמות והכוכבים נשמרים כרגיל.' : '🔓 כל הסוגיות פתוחות למשתמש הזה. ההתקדמות והכוכבים נשמרים כרגיל.';
    var off = document.getElementById('btnAdminOff'); if(off) off.hidden = !dev;
    if(b){
      b.hidden = dev;
      b.textContent = prof ? '🔒 החזרת הנעילה הרגילה' : '🔓 פתיחת כל הסוגיות (קוד מנהל)';
    }
  }
  document.getElementById('btnAdminOff').addEventListener('click', function(){
    setAdminDevice(false); refreshAdminOpenButton(); renderMap();
  });
  document.getElementById('btnAdminOpenAll').addEventListener('click', function(){
    if(adminProfileOn()){ setAdminProfile(false); refreshAdminOpenButton(); renderMap(); return; }
    requestAdminSkip(function(){ setAdminProfile(true); refreshAdminOpenButton(); renderMap(); }, {
      title: 'פתיחת כל הסוגיות',
      text: 'הזינו את קוד המנהל כדי לפתוח למשתמש הזה את כל הסוגיות, בלי לסיים את הקודמות. אפשר להחזיר את הנעילה הרגילה בכל רגע.'
    });
  });
  // hidden entry: open the app with "?admin" (once per browser), enter the admin code; the same address turns it off again
  // a profile named "מנהל" asks for the admin code once per session; approving opens everything for that profile (kept until switched off)
  function handleManagerProfile(){
    var prof = activeProfile();
    if(!prof || normalizeProfileName(prof.name) !== 'מנהל' || adminOpenAll()) return;
    try{ if(sessionStorage.getItem('gemaraManagerCodeOk')){ sessionStorage.removeItem('gemaraManagerCodeOk'); setAdminProfile(true); refreshAdminOpenButton(); renderMap(); return; } }catch(e){}
    var flag = 'gemaraManagerAsked:' + prof.id;
    try{ if(sessionStorage.getItem(flag)) return; }catch(e){}
    requestAdminSkip(function(){
      setAdminProfile(true); refreshAdminOpenButton(); renderMap();
    }, {
      onCancel: function(){ try{ sessionStorage.setItem(flag, '1'); }catch(e){} },
      title: 'פרופיל מנהל',
      text: 'הזינו את קוד המנהל כדי לפתוח את כל הסוגיות בפרופיל הזה. אפשר ללחוץ ביטול ולהמשיך כרגיל.'
    });
  }
  function handleAdminParam(){
    var params;
    try{ params = new URLSearchParams(location.search); }catch(e){ return; }
    if(!params.has('admin')) return;
    params.delete('admin');
    try{ history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params.toString() : '') + location.hash); }catch(e){}
    var turnOff = adminDeviceOn();
    requestAdminSkip(function(){
      setAdminDevice(!turnOff); refreshAdminOpenButton(); renderMap();
    }, turnOff ? {
      force: true,
      title: 'כיבוי מצב מנהל',
      text: 'מצב מנהל פעיל בדפדפן הזה (כל הסוגיות פתוחות). הזינו את קוד המנהל כדי לכבות אותו.'
    } : {
      title: 'מצב מנהל — כל הסוגיות פתוחות',
      text: 'הזינו את קוד המנהל כדי לפתוח את כל הסוגיות בדפדפן הזה, לכל המשתמשים בו. הכתובת עם admin? תכבה את המצב שוב.'
    });
  }
  // "continue" on the summary screen: straight to the next unit of the path (word station / beit din / next sugya) without going back to the map
  var summaryNextId = null;
  function renderSummaryNext(){
    var row = document.getElementById('summaryNextRow'), btn = document.getElementById('btnSummaryNext');
    row.hidden = true; summaryNextId = null;
    document.getElementById('btnSummaryMap').className = 'btn btn-primary';
    try{
      var cur = readLastUnits()[activeChapterId];
      var units = activeUnits();
      var idx = units.findIndex(function(u){ return u.id === cur; });
      if(idx < 0 || idx + 1 >= units.length) return;
      var next = units[idx + 1];
      if(next.locked || !isUnlocked(idx + 1)) return;
      summaryNextId = next.id;
      btn.textContent = '▶ המשך: ' + next.title;
      row.hidden = false;
      document.getElementById('btnSummaryMap').className = 'btn btn-ghost';
    }catch(e){}
  }
  document.getElementById('btnSummaryNext').addEventListener('click', function(){
    if(summaryNextId) openUnit(summaryNextId);
  });
  document.getElementById('btnSummaryMap').addEventListener('click', function(){ show('map'); });
  document.getElementById('btnToggleChassidic').addEventListener('click', function(){
    var el = document.getElementById('summaryChassidic');
    el.hidden = !el.hidden;
  });

  // ---------- boot ----------
  async function reconnectCloud(){
    if(!cloudReady || !cloudProfile() || cloudPushRunning) return;
    await cloudPullForProfile(cloudProfile(),false);
    var state = readCloudState(ACTIVE_PROFILE_ID);
    if(Object.keys(state.dirty).length || localStorage.getItem(pKey(RESTORE_PENDING_KEY))) scheduleCloudPush();
  }
  document.getElementById('btnCloudRetry').addEventListener('click', reconnectCloud);
  window.addEventListener('online',reconnectCloud);
  window.addEventListener('offline',function(){ if(cloudProfile() && cloudReady) setCloudStatus('offline'); });
  function start(){
    initOffline();
    document.getElementById('btnWelcomeEnter').disabled = false;
    var skipWelcome = false;
    try{
      if(sessionStorage.getItem(WELCOME_RESOLVED_KEY) === '1'){
        skipWelcome = true;
        sessionStorage.removeItem(WELCOME_RESOLVED_KEY);
      }
    }catch(e){}
    if(skipWelcome || rememberedProfile() === ACTIVE_PROFILE_ID){
      continueBootAfterWelcome(skipWelcome);
    } else {
      renderWelcomeQuickList();
      show('welcome');
    }
  }
  start();
  var hadAdminParam = /[?&]admin\b/.test(location.search);
  handleAdminParam();
  if(!hadAdminParam) handleManagerProfile();
})();
