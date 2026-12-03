/* WorkDiary service worker — offline shell + push notifications.
   Handles the raw 'push' event directly (no Firebase SDK inside the SW), which
   is the most reliable way to draw web notifications. Lives under /workdiary/
   so it works on GitHub Pages project sites. */

const CACHE = 'workdiary-v195';
/* Cloudflare Worker that sends pushes AND (new) writes quick replies to Firestore. */
const PUSH_ENDPOINT = 'https://ediary-push.monishlic-8e8.workers.dev/';

/* ---- Lock-screen / background notifications (raw Web Push) ---- */
self.addEventListener('push', function(event){
  var payload = {};
  try { payload = event.data ? event.data.json() : {}; }
  catch(e){ try { payload = { data:{ body: event.data.text() } }; } catch(_){ payload = {}; } }
  var d = payload.data || {};
  var n = payload.notification || {};
  var title = d.title || n.title || 'E-Diary';
  var body  = d.body  || n.body  || '';
  var tag   = d.tag   || n.tag   || 'ediary';
  // A call ring is only valid for a short window. If FCM delivered it late (device was
  // offline/asleep), the call was long since declined/missed — don't ring minutes later.
  if(d.kind === 'call' && d.ts && (Date.now() - Number(d.ts)) > 60000){ return; }
  event.waitUntil(
    clients.matchAll({ type:'window', includeUncontrolled:true }).then(function(list){
      // If an app window is focused, it shows its own in-app alert — skip the OS popup
      // to avoid a duplicate. Otherwise (closed / background) show the lock-screen popup.
      var focused = list.some(function(c){ return c.focused === true || c.visibilityState === 'visible'; });
      if(focused && d.force !== '1') return;   // force:'1' (e.g. the test push) always shows, even with the app open
      // Duration model:
      //   d.close = number of seconds → auto-dismiss after that (e.g. 3 or 6).
      //   no d.close (and not sticky:'0') → "stay until tapped".
      //   legacy sticky:'0' → treat as a 6s auto-dismiss.
      var closeSecs = parseInt(d.close, 10);
      if(isNaN(closeSecs) && d.sticky === '0') closeSecs = 6;
      var timed = !isNaN(closeSecs) && closeSecs > 0;
      var opts = {
        body: body,
        icon: 'icon-192.png?v=3',
        badge: 'icon-192.png?v=3',
        tag: tag,
        renotify: true,
        requireInteraction: !timed,   // stay until tapped, unless a close-time is given
        data: d
      };
      // Chat / DM / mention notifications get quick-reply buttons.
      // Desktop shows the first two; Android shows all three (and an inline text box for Reply).
      if(d.quick === '1'){
        opts.actions = [
          { action:'reply',    type:'text', title:'Reply', placeholder:'Type a reply…' },
          { action:'thumbsup', title:'👍 Thumbs up' },
          { action:'okay',     title:'Okay' }
        ];
      }
      // Incoming call → Answer / Decline straight from the notification.
      if(d.kind === 'call'){
        opts.actions = [
          { action:'call-answer',  title:'📞 Answer' },
          { action:'call-decline', title:'Decline' }
        ];
        opts.requireInteraction = true;
      }
      return self.registration.showNotification(title, opts).then(function(){
        // Auto-dismiss timed notifications after the requested number of seconds.
        if(timed){
          return new Promise(function(res){ setTimeout(res, closeSecs*1000 + 200); }).then(function(){
            return self.registration.getNotifications({ tag: tag }).then(function(ns){ ns.forEach(function(nn){ nn.close(); }); });
          });
        }
      });
    })
  );
});

function focusApp(){
  return clients.matchAll({ type:'window', includeUncontrolled:true }).then(function(list){
    for(var i=0;i<list.length;i++){ if('focus' in list[i]) return list[i].focus(); }
    if(clients.openWindow) return clients.openWindow('./');
  });
}

/* Answer/Decline tapped on a call notification. Tell any open tab to act; for Answer
   bring a tab forward (camera/mic need a visible page) or open one; Decline is silent
   if a tab is open (it writes the decline), else opens briefly to write it. */
function routeCall(d, act){
  var cid = d.callId || (d.tag || '').replace(/^call-/, '');
  var answer = (act === 'call-answer');
  var msg = { type:'ediary-call', action: answer ? 'answer' : 'decline', callId: cid };
  return clients.matchAll({ type:'window', includeUncontrolled:true }).then(function(list){
    list.forEach(function(c){ try{ c.postMessage(msg); }catch(e){} });
    if(answer){
      for(var i=0;i<list.length;i++){ if('focus' in list[i]) return list[i].focus(); }
      if(clients.openWindow) return clients.openWindow('./?call=' + encodeURIComponent(cid) + '&answer=1');
    } else {
      if(list.length) return;   // an already-open tab records the decline; never open the app just to decline
      return fetch(PUSH_ENDPOINT, { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ type:'call', action:'decline', callId: cid }) }).catch(function(){});
    }
  });
}

/* Post a quick reply to the Worker, which writes it to Firestore and pushes the
   other person. Then show a small confirmation so the user knows it went through. */
function sendQuickReply(d, text){
  return fetch(PUSH_ENDPOINT, {
    method:'POST',
    headers:{ 'Content-Type':'application/json' },
    body: JSON.stringify({ type:'reply', kind:d.kind || 'dm', meId:d.meId || '', peerId:d.peerId || '', channel:d.channel || '', text: text })
  }).then(function(r){
    if(!r.ok) throw new Error('reply failed');
    return self.registration.showNotification('E-Diary', {
      body: '✓ Sent: ' + text, icon:'icon-192.png?v=3', badge:'icon-192.png?v=3',
      tag: (d.tag || 'ediary') + '-sent', requireInteraction:false
    });
  }).catch(function(){
    return self.registration.showNotification('E-Diary', {
      body: '⚠️ Couldn’t send your reply — tap to open and try again.',
      icon:'icon-192.png?v=3', badge:'icon-192.png?v=3', tag:(d.tag || 'ediary') + '-fail'
    });
  });
}

self.addEventListener('notificationclick', function(event){
  var d = (event.notification && event.notification.data) || {};
  var act = event.action;
  event.notification.close();
  if(d.kind === 'call' && (act === 'call-answer' || act === 'call-decline')){
    event.waitUntil(routeCall(d, act));
    return;
  }
  if(d.quick === '1' && (act === 'thumbsup' || act === 'okay' || act === 'reply')){
    var text = act === 'thumbsup' ? '👍' : (act === 'okay' ? 'Okay' : (event.reply || ''));
    // Reply tapped with no inline text (e.g. desktop) → open the app to type.
    if(act === 'reply' && !text){ event.waitUntil(focusApp()); return; }
    event.waitUntil(sendQuickReply(d, text));
    return;
  }
  event.waitUntil(focusApp());
});

/* ---- Offline shell (same-origin GET only) ---- */
self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(
  caches.keys().then(function(keys){ return Promise.all(keys.map(function(k){ if(k!==CACHE) return caches.delete(k); })); })
    .then(function(){ return self.clients.claim(); })
); });
self.addEventListener('fetch', function(e){
  try{
    var url = new URL(e.request.url);
    if(e.request.method !== 'GET' || url.origin !== location.origin) return;
    e.respondWith(
      fetch(e.request).then(function(r){
        var copy = r.clone();
        caches.open(CACHE).then(function(c){ try{ c.put(e.request, copy); }catch(_){} });
        return r;
      }).catch(function(){ return caches.match(e.request); })
    );
  }catch(_){}
});
