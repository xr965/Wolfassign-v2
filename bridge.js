(() => {
  'use strict';
  const $ = (key) => document.getElementById(key);
  const host = document.body.dataset.page === 'host';
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const randomID = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), v => alphabet[v & 31]).join('');
  const code = host ? randomID(8) : new URLSearchParams(location.search).get('room')?.trim().toUpperCase();
  const hostID = 'wolfassign-v2-' + code;
  const base = new URL('./', location.href).href.slice(0, -1);
  const web = window.WolfassignWeb = {connect, invite, update};
  let running = false;
  let occupied = false;
  let wake;

  function status(text = '', danger = false) {
    $('statusText').textContent = text;
    $('connection').hidden = !text;
    $('connection').classList.toggle('problem', danger);
  }

  function connect() {
    const socket = {readyState: 0};
    if (host) web.hostSocket = socket;
    queueMicrotask(() => {
      if (!window.Peer || !window.RTCPeerConnection || !window.WebAssembly) {
        status('此浏览器无法建立对局。请用新版 Chrome、Edge 或 Safari 打开。', true);
        return;
      }
      if (host) {
        startHost(socket).catch(() => {
          status('主持程序加载失败，请检查网络后刷新页面。', true);
          $('net').textContent = '加载失败';
        });
      } else if (/^[A-HJ-NP-Z2-9]{8}$/.test(code || '')) {
        joinHost(socket);
      } else {
        location.replace('./');
      }
    });
    return socket;
  }

  function invite(url) {
    $('roomNumber').textContent = code;
    $('copyInvite').onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        $('copyInvite').textContent = '链接已复制';
        setTimeout(() => { $('copyInvite').textContent = '复制邀请链接'; }, 1800);
      } catch {
        $('url').hidden = false;
        window.getSelection().selectAllChildren($('url'));
        $('copyInvite').textContent = '长按下方链接复制';
      }
    };
  }

  function update(state) {
    occupied = state.players.length > 0;
    running = state.started && !state.winner;
    document.body.classList.toggle('started', state.started);
    if (web.audioState) web.audioState(state);
  }

  async function keepAwake() {
    if (document.hidden || !navigator.wakeLock || (wake && !wake.released)) return;
    try { wake = await navigator.wakeLock.request('screen'); } catch { /* optional */ }
  }

  function offerReview(name, data, markdown) {
    for (const [id, ext, text, type] of [
      ['reviewFile', 'json', data, 'application/json'], ['reviewMD', 'md', markdown, 'text/markdown']
    ]) {
      const link = $(id);
      if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
      link.href = URL.createObjectURL(new Blob([text], {type: type + ';charset=utf-8'}));
      link.download = name + '.' + ext;
    }
  }

  async function loadEngine() {
    const go = new Go();
    const res = await fetch('./room.wasm');
    if (!res.ok) throw new Error('room.wasm ' + res.status);
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), go.importObject);
    return new Promise((resolve, reject) => {
      window.wolfassignReady = (start, event) => {
        delete window.wolfassignReady;
        resolve({start, event});
      };
      go.run(instance).then(() => {
        status('主持程序已停止，请重新开房。', true);
        reject(new Error('Engine stopped'));
      }, reject);
    });
  }

  async function startHost(socket) {
    status('正在载入主持程序，首次打开需要几秒钟…');
    const {start, event} = await loadEngine();
    const links = new Map();
    let lastID = 0;
    // Queue callbacks so a UI response cannot re-enter Go mid-broadcast.
    const emit = (id, data) => queueMicrotask(() => {
      if (id === 0) {
        socket.onmessage({data});
        return;
      }
      const ch = links.get(id);
      if (!ch?.open) return;
      if (data == null || ch.bufferSize > 64) ch.close();
      else ch.send(data);
    });
    web.qr = start(code, base, emit, offerReview);
    if (!web.qr) throw new Error('Could not open room');
    socket.send = (raw) => event(0, 'message', raw);
    socket.readyState = 1;
    socket.onopen();
    event(0, 'open');
    $('hostBody').hidden = false;
    window.addEventListener('beforeunload', (e) => {
      if (!running && !occupied) return;
      e.preventDefault();
      e.returnValue = true;
    });
    keepAwake();
    document.addEventListener('visibilitychange', keepAwake);
    document.addEventListener('click', keepAwake, {once: true});

    function admit(ch) {
      // A client can only submit a game message over its own numbered link.
      // The sender cannot select a different link or become the host.
      if (links.size >= 40 || ch.label !== 'wolfassign-v2' || ch.serialization !== 'binary') {
        ch.close();
        return;
      }
      const id = ++lastID;
      links.set(id, ch);
      const timer = setTimeout(() => { drop(); ch.close(); }, 20000);
      let admitted = false, count = 0, since = 0;
      function drop() {
        clearTimeout(timer);
        if (links.delete(id) && admitted) event(id, 'close');
      }
      ch.on('close', drop);
      ch.on('error', () => { drop(); ch.close(); });
      ch.on('open', () => {
        if (!links.has(id)) return;
        clearTimeout(timer);
        admitted = true;
        event(id, 'open');
      });
      ch.on('data', (raw) => {
        if (!admitted || !links.has(id)) return;
        const now = performance.now();
        if (now - since > 1000) { count = 0; since = now; }
        if (typeof raw !== 'string' || raw.length > 8192 || ++count > 25) {
          drop(); ch.close(); return;
        }
        event(id, 'message', raw);
      });
    }

    let peer, timer;
    function signal() {
      status('正在连接房间服务…');
      $('net').textContent = '连接中';
      $('net').className = 'net wait';
      const current = peer = new Peer(hostID, {secure: true, debug: 0});
      current.on('connection', admit);
      current.on('open', () => {
        clearTimeout(timer);
        status();
        $('net').className = 'net on';
        $('net').textContent = '在线';
        $('copyInvite').disabled = false;
      });
      function retry() {
        if (current !== peer) return;
        $('net').textContent = '重连中';
        $('net').className = 'net wait';
        status('暂时无法邀请新玩家，正在重连。请保持主持页打开。', true);
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (current.destroyed) signal();
          else if (current.disconnected) current.reconnect();
        }, 5000);
      }
      current.on('disconnected', retry);
      current.on('error', err => {
        if (err.type === 'unavailable-id') {
          clearTimeout(timer);
          status('这个房间号已被占用，请返回首页重新创建。', true);
          $('copyInvite').disabled = true;
        } else if (current.destroyed || current.disconnected) retry();
      });
    }
    signal();
  }

  function joinHost(socket) {
    $('code').textContent = code;
    status('正在连接主持人…');
    const peer = new Peer('wolfassign-player-' + randomID(22), {secure: true, debug: 0});
    let channel;
    const timer = setTimeout(() => finish('未能连接主持人，请尝试同一 Wi-Fi 或更换网络。'), 18000);
    function leavePage() { peer.destroy(); }
    function finish(message = '连接已断开。') {
      if (socket.readyState === 3) return;
      socket.readyState = 3;
      clearTimeout(timer);
      window.removeEventListener('pagehide', leavePage);
      status(message + ' 正在重试…', true);
      peer.destroy();
      socket.onclose();
    }
    peer.on('open', () => {
      channel = peer.connect(hostID, {reliable: true, serialization: 'binary', label: 'wolfassign-v2'});
      channel.on('open', () => {
        clearTimeout(timer);
        status();
        socket.readyState = 1;
        socket.send = (raw) => channel.send(raw);
        socket.onopen();
      });
      channel.on('data', data => {
        if (typeof data === 'string' && socket.readyState === 1) socket.onmessage({data});
      });
      channel.on('close', () => finish());
      channel.on('error', () => finish());
    });
    peer.on('connection', ch => ch.close());
    peer.on('error', err => {
      if (channel?.open) return;
      finish(err.type === 'peer-unavailable' ? '房间不存在或主持人已离线，请核对房间号。' : '无法连接房间服务，请检查网络。');
    });
    window.addEventListener('pagehide', leavePage, {once: true});
  }
})();
