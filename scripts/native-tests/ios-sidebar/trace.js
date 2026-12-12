const sidebarTrace = (() => {
  // Clip candidate points to the visible row: landscape can leave a row partly offscreen.
  localStorage.setItem('i18nextLng', 'en');
  const targets = { chat: 'emma@fluux.chat', archive: 'james@fluux.chat', room: 'design@conference.fluux.chat' };
  const names = {chat: 'Emma Wilson', archive: 'James Chen', room: 'Design Review'};
  const rowSel = '[data-conv-id],[data-room-jid]', menuSel = '[data-sidebar-row-menu]';
  const all = (sel, root = document) => [...root.querySelectorAll(sel)];
  const rowID = e => e?.dataset.convId || e?.dataset.roomJid || null;
  const closestRow = e => rowID(e?.closest?.(rowSel));
  const describe = e => closestRow(e) || e?.closest?.(menuSel) && 'row-menu' || e?.closest?.('[data-nav]')?.dataset.nav || e?.tagName || null;
  const text = e => (e?.innerText || e?.textContent || '').trim().replace(/\s+/g,' ');
  const view = () => [0,0,innerWidth,innerHeight];
  const rect = el => { const r = el.getBoundingClientRect(); return [r.left,r.top,r.right,r.bottom]; };
  const clip = el => {
    const v = view();
    const intersect = (r,x,y) => {
      if(x) { v[0] = Math.max(v[0],r[0]); v[2] = Math.min(v[2],r[2]); }
      if(y) { v[1] = Math.max(v[1],r[1]); v[3] = Math.min(v[3],r[3]); }
    };
    intersect(rect(el),true,true);
    for (let p = el.parentElement; p; p = p.parentElement) {
      const css = getComputedStyle(p), clipped = x => /auto|scroll|hidden|clip/.test(x);
      if (clipped(css.overflowX) || clipped(css.overflowY)) intersect(rect(p),clipped(css.overflowX),clipped(css.overflowY));
    }
    return v;
  };
  const inRect = ([x,y],[l,t,r,b], inset=0) => x > l+inset && x < r-inset && y > t+inset && y < b-inset;
  const point = (e, preferText = false) => {
    if (!e || !e.getClientRects().length) return null;
    const v = clip(e), [l,t,r,b] = v;
    for (const fx of preferText ? [.60,.48,.74] : [.5,.3,.7]) {
      for (const fy of [.50,.40,.65]) {
        const p = [l+(r-l)*fx,t+(b-t)*fy];
        if (inRect(p,v,4) && e.contains(document.elementFromPoint(...p))) return p;
      }
    }
    return null;
  };
  const rowFor = which => all(rowSel).find(e => rowID(e) === targets[which]);
  const listFor = e => e?.closest('.sidebar-scroll');
  const button = (root, pattern) => all('button,[role="menuitem"]',root).find(e => pattern.test(e.getAttribute('aria-label') || text(e)) && point(e));
  const state = which => {
    const row = rowFor(which), list = listFor(row), menu = document.querySelector(menuSel);
    const pin = menu && button(menu, /^(Pin (chat|room)|Épingler (la discussion|le salon))$/i);
    const unpin = menu && button(menu, /^Unpin (chat|room)$/i);
    const archive = menu && button(menu, /^Archive$/i);
    const header = all('header').find(e => {
      const button = e.querySelector('[data-header-overflow-trigger]');
      if (!button) return false;
      const [l,t,r,b] = clip(button);
      return r-l>4 && b-t>4 && getComputedStyle(button).visibility==='visible';
    });
    const title = text(header?.querySelector('.type-view-title')) || null;
    const back = header && button(header, /^Back(?: to |$)|^Retour(?: |$)/i);
    const marker = row ? all('[aria-label],[title]',row).filter(e => /^(Pinned|Épinglé)$/i.test(e.getAttribute('aria-label') || e.getAttribute('title') || '')).length : 0;
    const rows = row ? all(rowSel).filter(e => rowID(e) === rowID(row)).length : 0;
    const listBox = list && clip(list);
    let drag = null;
    if (listBox) {
      const [l,t,r,b] = listBox;
      const up = list.scrollHeight-list.clientHeight-list.scrollTop >= list.scrollTop;
      for (const fx of [.22,.42,.67,.83]) for (const fy of up ? [.84,.73,.60,.48] : [.19,.30,.40,.52]) {
        const rowRect = row && clip(row);
        if (!rowRect) continue;
        const p = [l+(r-l)*fx,rowRect[1]+(rowRect[3]-rowRect[1])*fy], dist = Math.min(155,(b-t)*.47);
        const q = [p[0],up ? Math.max(t+12,p[1]-dist) : Math.min(b-12,p[1]+dist)];
        const hit = document.elementFromPoint(...p);
        if (!drag && inRect(p,listBox,7) && inRect(q,listBox,7) && Math.abs(p[1]-q[1]) > 45 && row?.contains(hit) && !hit.closest(menuSel)) drag = [p,q];
      }
    }
    const alternateId = which !== 'room' ? 'james@fluux.chat' : 'team@conference.fluux.chat';
    const alternate = all(rowSel).find(e => rowID(e) === alternateId);
    return { ready: !!window.__demoClient, viewport: view().slice(2), panes: document.documentElement.dataset.panes || '', compact:document.documentElement.hasAttribute('data-compact-landscape'),
      overlay: !!document.querySelector('[data-testid="slide-over-backdrop"]'), alternate: point(alternate),
      row: point(row,true), rows, marker, rowID: rowID(row), list: listBox, drag,
      archived: !!document.querySelector('[aria-label="Show active conversations"][aria-pressed="true"]'),
      top: list?.scrollTop ?? null, max: list ? list.scrollHeight-list.clientHeight : null,
      title, rightThread: title === names[which], header: point(header?.querySelector('[data-header-overflow-trigger]')), back: point(back),
      nav: point(document.querySelector(`[data-nav="${which === 'room' ? 'rooms' : 'messages'}"]`)),
      menu: !!menu, pin: point(pin), unpin: point(unpin), archive: point(archive),
    };
  };
  let seq = 0;
  const events = [];
  const push = x => { events.push({seq:++seq,time:performance.now(),...x}); if(events.length>160) events.shift(); };
  for(const type of ['touchstart','touchmove','touchcancel','touchend','pointerdown','pointercancel','click','scroll']) {
    document.addEventListener(type, ev => {
      const p = ev.changedTouches?.[0] || ev, pos = Number.isFinite(p.clientX) ? [p.clientX,p.clientY] : null;
      const hit = pos && document.elementFromPoint(...pos), r = ev.target?.closest?.(rowSel), l = listFor(r);
      push({type, pos, target:describe(ev.target), hit:describe(hit), trusted:ev.isTrusted, detail:ev.detail, pointerType:ev.pointerType, touchId:p.identifier, pointerId:ev.pointerId, cancelable:ev.cancelable,
        inRow:type==='touchstart' && !!(pos && r && l && inRect(pos,clip(r),2) && inRect(pos,clip(l),2)),
        menu:!!document.querySelector(menuSel), top:ev.target?.classList?.contains('sidebar-scroll') ? ev.target.scrollTop : undefined });
    },{capture:true,passive:true});
  }
  // React handles touchend on the app root. Read cancellation after that handler.
  for (const type of ['touchend', 'touchcancel']) {
    window.addEventListener(type, event => {
      push({type: type === 'touchend' ? 'release-default' : 'cancel-default', trusted:event.isTrusted,
        touchId:event.changedTouches[0]?.identifier, prevented:event.defaultPrevented});
    },{passive:true});
  }
  let menu = false;
  new MutationObserver(() => {
    const next = !!document.querySelector(menuSel);
    if (menu !== next) { menu = next; push({type: menu ? 'menu-open' : 'menu-close'}); }
  }).observe(document,{subtree:true,childList:true});
  const timer = setInterval(() => { if (!window.__demoClient) return; clearInterval(timer); window.__demoClient.stopAnimation(); }, 40);
  return {
    state,
    trace: () => ({seq,now:performance.now(),events}),
    center(which) { rowFor(which)?.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}); return state(which); },
    // Extend the disposable history through SDK events so portrait can actually scroll.
    fill(which) {
      const client = window.__demoClient;
      if (!client || state(which).max >= 100 || typeof client.emitSDK !== 'function') return state(which);
      if (which === 'chat') {
        const names = ['Nora Martin','Elias Chen','Leah Patel','Daniel Kim','Rosa Diaz','Maya Singh','Leo Brooks','Hana Park','Sarah Reed','Omar Ali','Mina Ito','Lina Santos'];
        names.forEach((name,i) => {
          const id = name.toLowerCase().replace(' ','.')+'@fluux.chat';
          const message = {id:`sidebar-scroll-demo-${i}`,conversationId:id,from:id,to:'you@fluux.chat',type:'chat',body:'Thanks for the update.',timestamp:new Date(Date.now() - (10+i)*86400000),isOutgoing:false};
          client.emitSDK('chat:conversation',{conversation:{id,name,type:'chat',unreadCount:0,lastMessage:message}});
        });
      } else {
        ['Engineering','Release Planning','Customer Support','Product Research','Documentation','Community','Incident Review','Conference Planning','Testing','Translations','Working Group','Workshop'].forEach(name => {
          const jid = name.toLowerCase().replace(' ','-')+'@conference.fluux.chat';
          client.emitSDK('room:added',{room:{jid,name,isBookmarked:true,joined:false,autojoin:false,unreadCount:0}});
        });
      }
      return state(which);
    },
  };
})();

// A loopback-only relay. Commands may inspect or center a row but never dispatch input.
;(async () => {
  const p = sidebarTrace, url = 'http://127.0.0.1:45895/sidebar/';
  const shell = () => ({tauri:!!window.__TAURI_INTERNALS__, location:location.protocol, ua:navigator.userAgent,
                        nativeOS:window.__TAURI_OS_PLUGIN_INTERNALS__?.platform ?? null});
  while (true) {
    try {
      const response = await fetch(url+'sample', {method:'POST', headers:{'Content-Type':'text/plain'},
        body: JSON.stringify({pairing:sidebarPairing,shell:shell(), states:{chat:p.state('chat'),archive:p.state('archive'),room:p.state('room')}, trace:p.trace()})});
      const command = await response.json();
      if (command && ['center','fill'].includes(command.action) && ['chat','archive','room'].includes(command.kind)) p[command.action](command.kind);
    } catch {
      // XCTest reports a missing relay or a stopped WebView as a setup failure.
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
})();
