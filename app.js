(() => {
  'use strict';

  const P = document.body.dataset.page || 'player';
  const ROOM = (new URLSearchParams(location.search).get('room') || '').trim().toUpperCase();
  const web = window.WolfassignWeb;
  const seatKey = web ? 'wa.me.' + ROOM : 'wa.me';
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let state = null;
  // 所有截止时间都是服务端的毫秒时间戳，所以“现在”也必须按服务端的钟走。
  // 手机自己的时钟可能和电脑差几秒；以前暂停时用服务端的 pausedAt、继续后又切回
  // 手机的 Date.now()，时间就会在继续的一瞬间跳掉几秒。这里用每次快照里的 ts
  // 做基准，再用单调时钟往前走，两边就一致了。
  let srvTS = 0;
  let srvAt = 0;
  const monoNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  function noteServerTime(ts) {
    if (!ts) return;
    srvTS = ts;
    srvAt = monoNow();
  }
  const clockNow = () => {
    // 暂停期间所有倒计时都停在按下的那一刻；继续时服务端会把暂停时长补回来。
    if (state && state.paused && state.pausedAt) return state.pausedAt;
    if (!srvTS) return Date.now();
    return srvTS + (monoNow() - srvAt);
  };
  let me = loadMe();
  let ws = null;
  let retry = 0;
  let reTimer = null;
  let pingTimer = null;
  let pendingSeat = 0;
  let triedToken = false;

  let roles = [];   // hello 里的角色清单（主机配身份用）
  let boards = [];  // 预设组合
  let comp = loadComp(); // 主机本地正在编的身份构成

  let claimSel = '';
  let askKey = '';
  let askSel = [];
  let askTimer = null;

  let roleOpen = false;   // 发牌后身份默认盖住，只有本人点「查看身份」才展开
  let roleDealt = false;  // 上一帧的“是否已发牌”，用来在新一局自动盖回去
  let roleSeat = 0;
  let guideOpen = false;  // 「技能说明」弹层：开着就一直留着，直到本人关掉

  const classLabel = (role) => {
    if (!role) return '';
    if (role.class === 'god') return '神职';
    if (role.class === 'wolf') return '狼人';
    if (role.class === 'villager') return '平民';
    if (role.camp === 'third') return '第三方';
    return '特殊身份';
  };

  let revealTimer = null;
  let holdTimer = null;
  let sentInitial = false;

  const campKey = (role) => {
    if (!role) return 'villager';
    if (role.camp === 'wolf') return 'wolf';
    if (role.camp === 'third') return 'third';
    if (role.class === 'god') return 'god';
    if (role.class === 'villager') return 'villager';
    return 'god';
  };
  const campName = (role) => {
    if (!role) return '';
    if (role.camp === 'wolf') return '狼人阵营';
    if (role.camp === 'third') return '第三方';
    return '好人阵营';
  };

  // ---------- 本地身份 ----------

  function loadMe() {
    try {
      const v = JSON.parse(localStorage.getItem(seatKey) || 'null');
      return v && v.token ? v : null;
    } catch (e) {
      return null;
    }
  }

  function saveMe(v) {
    me = v;
    try {
      if (v) localStorage.setItem(seatKey, JSON.stringify(v));
      else localStorage.removeItem(seatKey);
    } catch (e) {
      /* 隐私模式写不了就算了 */
    }
  }

  function loadComp() {
    try {
      const v = JSON.parse(localStorage.getItem('wa.comp') || 'null');
      return v && typeof v === 'object' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function saveComp(v) {
    comp = v;
    try {
      localStorage.setItem('wa.comp', JSON.stringify(v));
    } catch (e) {
      /* 忽略 */
    }
  }

  // ---------- 连接 ----------

  function setNet(kind, text) {
    const el = $('net');
    if (!el) return;
    el.className = 'net ' + kind;
    el.textContent = text || (kind === 'on' ? '在线' : kind === 'wait' ? '重连中' : '离线');
  }

  function send(obj) {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch (e) {
        return false;
      }
    }
    return false;
  }

  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    if (reTimer) {
      clearTimeout(reTimer);
      reTimer = null;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let sock;
    try {
      sock = web ? web.connect(ROOM) : new WebSocket(proto + '//' + location.host + '/ws' + (P === 'host' ? '?host=1' : ''));
    } catch (e) {
      scheduleRetry();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      retry = 0;
      setNet('on');
      if (P !== 'host' && me && me.token) {
        triedToken = true;
        send({ type: 'join', token: me.token, nick: me.nick, room: ROOM });
      }
      startPing();
    };
    sock.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      onMsg(m);
    };
    sock.onclose = () => {
      if (ws === sock) ws = null;
      setNet('wait');
      stopPing();
      scheduleRetry();
    };
    sock.onerror = () => {};
  }

  function scheduleRetry() {
    if (reTimer) return;
    const d = Math.min(8000, 300 * Math.pow(1.6, retry++));
    reTimer = setTimeout(() => {
      reTimer = null;
      connect();
    }, d);
  }

  // ---------- 心跳 ----------
  // 熄屏 / 切后台时不发心跳，主机看到的就是"离线"；点亮后立刻补一次，状态立刻恢复。

  function startPing() {
    stopPing();
    pingTimer = setInterval(() => {
      if (document.visibilityState === 'visible') send({ type: 'ping' });
    }, 8000);
  }

  function stopPing() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  // ---------- 消息 ----------

  function onMsg(m) {
    if (m.type === 'hello') {
      if ($('code')) $('code').textContent = m.code;
      roles = m.roles || [];
      boards = m.boards || [];
      if (P === 'host') {
        if ($('qr')) $('qr').src = web ? web.qr : '/qr.png?d=' + encodeURIComponent(m.url);
        if ($('url')) $('url').textContent = m.url.replace(/^http:\/\//, '');
        if (web) web.invite(m.url);
        if (m.reveal && $('revealSecs')) $('revealSecs').value = String(m.reveal);
        if (!comp) comp = boards.length ? Object.assign({}, boards[0].roles) : {};
        renderComp();
      }
      return;
    }

    if (m.type === 'joined') {
      saveMe({ token: m.token, seat: m.seat, nick: m.nick });
      triedToken = false;
      err('');
      return;
    }

    if (m.type === 'state') {
      state = m;
      if (web && P === 'host') web.update(m);
      noteServerTime(m.ts);
      if (m.you && me) saveMe(Object.assign({}, me, { seat: m.you.seat, nick: m.you.nick }));
      render();
      return;
    }

    if (m.type === 'kicked') {
      // 主机把人请出去了：本地凭证作废，退回选座页。服务端随后会断开这条连接，
      // 重连时不会再带 token，也就不会自动回到原来的座位。
      saveMe(null);
      triedToken = false;
      pendingSeat = 0;
      if (state) state.you = null;
      err(m.msg || '主机把你请出了房间');
      render();
      return;
    }

    if (m.type === 'reveal') {
      showReveal(m);
      return;
    }

    if (m.type === 'error') {
      if (triedToken) {
        // 主机重启过，旧凭证失效，退回选座
        triedToken = false;
        saveMe(null);
      }
      err(m.msg);
      render();
    }
  }

  // ---------- 渲染 ----------

  function render() {
    if (!state) return;
    if (P === 'host') return renderHost();
    return renderPlayer();
  }

  function renderHost() {
    if ($('code')) $('code').textContent = state.code;
    if ($('onlineCount')) $('onlineCount').textContent = `在线 ${state.online} / ${state.seats}`;

    // 第一次打开主机页时，把本地记住的身份构成推给服务端，免得编辑器里写着 9 人、房间里还是 0。
    // 如果服务端已经有配比（比如页面刷新过），就以服务端为准，不要用本地旧值盖回去。
    if (!sentInitial && !state.dealt) {
      sentInitial = true;
      if (state.seats > 0 && state.comp && state.comp.length) {
        const fromServer = {};
        for (const c of state.comp) if (c.want) fromServer[c.key] = c.want;
        saveComp(fromServer);
      } else if (compTotal() > 0) {
        sendComp();
      }
    }

    renderComp();
    renderDealMode();
    renderTimers();
    renderOps();
    renderFlow();
    renderClock();
    renderDayOps();
    renderSeats(false, state.started, !state.started || !!state.winner);
    renderTimeline();
    renderHostLog();
    renderReview();
    renderPause();
  }

  // 开局的时长设置：只回显，不主动覆盖正在输入的值。
  function renderTimers() {
    const sp = $('speechSecs');
    const vt = $('voteSecs');
    if (sp && document.activeElement !== sp && state.speechSecs) sp.value = state.speechSecs;
    if (vt && document.activeElement !== vt && state.voteSecs) vt.value = state.voteSecs;
    if ($('saveTimers')) {
      const locked = !!state.started && !state.winner;
      $('saveTimers').disabled = locked;
      $('saveTimers').title = locked ? '这一局已经开始了，下一局再改' : '';
    }
  }

  function renderFlow() {
    const card = $('flowCard');
    if (!card) return;
    card.hidden = !state.started;
    if (!state.started) return;

    if ($('flowPhase')) $('flowPhase').textContent = state.phase;
    if ($('turnText')) $('turnText').textContent = state.turn || '—';
    if ($('hostDead')) $('hostDead').textContent = deadText();

    const win = $('hostWin');
    if (win) {
      win.hidden = !state.winner;
      win.textContent = state.winner || '';
    }

    const night = $('nightBtn');
    if (night) {
      // 正常不用点：排好的夜到点会自己开始。只有真卡住了才把这个按钮露出来兜底。
      const stuck = !!state.dealt && !state.busy && !state.dayStage && !state.winner && !state.nightAt;
      night.hidden = !stuck;
      night.disabled = !stuck;
      night.textContent = state.night > 0 ? '立刻开始这一夜' : '开始第一夜';
    }
  }

  // 主机页的"几秒后自动天黑"。
  function renderAutoNight() {
    const el = $('autoNight');
    if (!el) return;
    if (!state || !state.nightAt || state.winner) {
      el.hidden = true;
      return;
    }
    const left = Math.max(0, Math.ceil((state.nightAt - clockNow()) / 1000));
    el.hidden = false;
    el.textContent = left > 0 ? `${left} 秒后自动天黑` : '正在入夜…';
  }

  // 主机页的钟表：当前阶段 + 还剩多久。数据来自服务端算好的 stage.until，
  // 跟正在行动的人手机上的倒计时是同一个截止时间；暂停时 stage.until 仍是暂停
  // 那一刻的值，clockNow() 也停在 pausedAt，所以两边一起冻住。
  function clockText(secs) {
    if (secs >= 60) {
      return Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
    }
    return secs + ' 秒';
  }

  function renderClock() {
    const card = $('hostClock');
    if (!card) return;
    if (!state) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    const started = !!state.started;
    const st = state.stage || {};
    const paused = !!state.paused;
    const key = started ? st.key || 'wait' : 'wait';
    card.dataset.key = key;
    card.classList.toggle('paused', paused);

    if ($('hcPause')) $('hcPause').hidden = !paused;

    let label;
    if (!started) {
      label = state.dealt ? '身份配好了，等主机开局' : '等待开局';
    } else if (state.winner) {
      label = '本局结束';
    } else {
      label = st.label || '—';
    }
    if ($('hcLabel')) $('hcLabel').textContent = label;

    const time = $('hcTime');
    const detail = $('hcDetail');
    const sub = paused ? '已暂停 · 时间冻结' : st.detail || '';

    if (!started) {
      if (time) time.textContent = '--:--';
      if (detail) detail.textContent = '开局后这里显示当前阶段和剩余时间';
      return;
    }
    if (state.winner) {
      if (time) time.textContent = '结束';
      if (detail) detail.textContent = state.winner;
      return;
    }

    const until = st.until || 0;
    if (!until) {
      if (time) time.textContent = '不限时';
      if (detail) detail.textContent = sub || '这一环没有限时';
      return;
    }

    const left = Math.max(0, Math.ceil((until - clockNow()) / 1000));
    if (time) time.textContent = left > 0 ? clockText(left) : '时间到';
    if (detail) detail.textContent = sub || '倒计时中';
  }

  // 顶栏的「剩 N 秒」和「几秒后自动天黑」都是实时表。夜里的快照只在对局推进时
  // 才来，不自己按 500ms 重绘的话，顶栏会停在夜刚开始的那个数字上——看起来就像
  // 计时器坏了。两只表都按 clockNow() 算，暂停时一起停在暂停那一刻。
  setInterval(() => {
    renderAutoNight();
    paintStageLeft();
    renderClock();
  }, 500);

  // 主机是裁判：谁被刀、谁被毒，都要看得清。
  function deadText() {
    const list = state.deaths || [];
    if (!list.length) return '无';
    // 主机端才拿得到死因；万一没带（旧快照、手工构造）就只报座位，别印出括号。
    return list
      .map((d) => (d.cause ? `${d.seat}号(${d.cause})` : `${d.seat}号`))
      .join('、');
  }

  // 玩家端只认"谁在夜里出局、谁在白天出局"：死因是别人的操作结果，
  // 服务端根本不发，这里也就拼不出细节，不再自己猜。
  function publicDeadText() {
    const list = state.deaths || [];
    if (!list.length) return '无';
    const night = [];
    const day = [];
    for (const d of list) {
      (d.period === 'night' ? night : day).push(`${d.seat} 号`);
    }
    const parts = [];
    if (night.length) parts.push(`夜晚 ${night.join('、')}`);
    if (day.length) parts.push(`白天 ${day.join('、')}`);
    return parts.join(' · ');
  }

  // ---------- 白天：发言 / 投票 / 遗言 ----------

  let dayTimer = null;

  function daySecsLeft(end) {
    if (!end) return '';
    return Math.max(0, Math.ceil((end - clockNow()) / 1000)) + ' 秒';
  }

  // 夜里「等待女巫操作中…」旁边那只倒计时：跟操作者手机上的截止时间是同一个，
  // 所以两边跳的是同一秒。没在等人、或者已经超时就整只藏掉。
  function paintStageLeft() {
    const el = $('stageLeft');
    if (!el) return;
    const until = state && state.stage && state.stage.until;
    if (!until) {
      el.hidden = true;
      return;
    }
    const left = Math.max(0, Math.ceil((until - clockNow()) / 1000));
    if (left <= 0) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.textContent = '剩 ' + left + ' 秒';
  }

  function startDayTimer() {
    if (dayTimer) return;
    dayTimer = setInterval(() => {
      if (!state) return;
      paintStageLeft();
      const el = $('dayLeft');
      const sp = state.speech;
      const lw = state.lastWords;
      if (el) {
        if (sp) el.textContent = daySecsLeft(sp.end);
        else if (lw) el.textContent = daySecsLeft(lw.end);
        else if (state.vote && state.vote.end) el.textContent = daySecsLeft(state.vote.end);
      }
      // 主机页的投票那一行也带上倒计时。
      const dt = $('dayTurn');
      if (dt && state.vote && state.vote.end && ['vote', 'pk_vote', 'sheriff_vote'].includes(state.dayStage)) {
        const base = dt.textContent.replace(/（剩 \d+ 秒）$/, '');
        dt.textContent = base + '（剩 ' + Math.max(0, Math.ceil((state.vote.end - clockNow()) / 1000)) + ' 秒）';
      }
      // 警徽移交和警长竞选没有 dayLeft 那一栏，倒计时写在备注里。
      const note = $('dayNote');
      if (note) {
        if (state.dayStage === 'badge' && state.badge) {
          const me = state.you ? state.you.seat : 0;
          const left = Math.max(0, Math.ceil(((state.badge.until || 0) - clockNow()) / 1000));
          if (state.badge.from === me) {
            note.textContent = left > 0 ? `你是警长，点一个人把警徽交给他（${left} 秒不接就作废）。` : '你是警长，点一个人把警徽交给他。';
          } else {
            note.textContent = `${state.badge.from} 号正在决定警徽交给谁${left > 0 ? `（${left} 秒）` : ''}。`;
          }
        } else if ((state.dayStage === 'sheriff_signup' || state.dayStage === 'sheriff_speech') && state.sheriffEnd) {
          const left = Math.max(0, Math.ceil((state.sheriffEnd - clockNow()) / 1000));
          const base = note.textContent.replace(/（剩 \d+ 秒）$/, '');
          note.textContent = left > 0 ? `${base}（剩 ${left} 秒）` : base;
        }
      }
    }, 500);
  }

  function stopDayTimer() {
    if (dayTimer) {
      clearInterval(dayTimer);
      dayTimer = null;
    }
  }

  function nickOf(seat) {
    const p = (state.players || []).find((x) => x.seat === seat);
    return p ? p.nick : '';
  }

  function seatLabel(seat) {
    const n = nickOf(seat);
    return n ? seat + ' 号 ' + n : seat + ' 号';
  }

  // 主机端的白天控制条：下一位 / 截止投票 / 平票处置 / 跳过遗言。
  function renderDayOps() {
    const box = $('dayOps');
    if (!box) return;
    const stage = state.dayStage || '';
    const on = !!state.started && !state.busy && !state.winner && !!stage;
    box.hidden = !on;

    for (const id of [
      'dayNext', 'daySkipSpeech', 'dayCloseVote', 'dayRevote', 'dayNoExile', 'daySkipLW',
      'daySheriffClose', 'daySheriffNext', 'daySheriffSkip', 'daySheriffCloseVote',
      'daySheriffRevote', 'daySheriffNone',
      'dayPkNext', 'dayPkSkip', 'dayPkClose',
      'dayBadgeDestroy',
    ]) {
      if ($(id)) $(id).hidden = true;
    }
    const tally = $('tallyList');
    if (tally) tally.replaceChildren();

    if (!on) {
      stopDayTimer();
      return;
    }

    const turn = $('dayTurn');
    const sp = state.speech;
    const vote = state.vote;
    const lw = state.lastWords;
    const star = (seat) => (state.sheriff === seat ? '★' : '');
    const rows = (state.tally || []).map((r) => star(r.seat) + r.seat + '号 ' + r.n + '票');

    if (stage === 'sheriff_signup') {
      if (turn) turn.textContent = state.turn || '等大家点「上警」';
      if ($('daySheriffClose')) $('daySheriffClose').hidden = false;
    } else if (stage === 'sheriff_speech' && sp) {
      if (turn) turn.textContent = `警上发言：${seatLabel(sp.seat)}（${sp.index}/${sp.total}）`;
      if ($('daySheriffNext')) $('daySheriffNext').hidden = false;
      if ($('daySheriffSkip')) $('daySheriffSkip').hidden = false;
    } else if (stage === 'sheriff_vote' && vote) {
      if (turn) turn.textContent = `警长投票：已投 ${vote.done}/${vote.total}（上警的人不投）`;
      if ($('daySheriffCloseVote')) $('daySheriffCloseVote').hidden = false;
      if (tally) tally.textContent = rows.length ? rows.join(' · ') : '还没有票';
    } else if (stage === 'sheriff_tie') {
      if (turn) turn.textContent = '警长平票：' + (state.tie || []).join('、') + ' 号';
      if ($('daySheriffRevote')) $('daySheriffRevote').hidden = false;
      if ($('daySheriffNone')) $('daySheriffNone').hidden = false;
      if (tally) tally.textContent = rows.join(' · ');
    } else if (stage === 'speech' && sp) {
      if (turn) turn.textContent = `发言：${seatLabel(sp.seat)}（${sp.index}/${sp.total}）`;
      if ($('dayNext')) $('dayNext').hidden = false;
      if ($('daySkipSpeech')) $('daySkipSpeech').hidden = false;
    } else if (stage === 'vote' && vote) {
      if (turn) turn.textContent = `投票：已投 ${vote.done}/${vote.total}`;
      if ($('dayCloseVote')) $('dayCloseVote').hidden = false;
      if (tally) tally.textContent = rows.length ? rows.join(' · ') : '还没有票';
    } else if (stage === 'pk' && sp) {
      if (turn) turn.textContent = `PK 发言：${seatLabel(sp.seat)}（${sp.index}/${sp.total}）`;
      if ($('dayPkNext')) $('dayPkNext').hidden = false;
      if ($('dayPkSkip')) $('dayPkSkip').hidden = false;
    } else if (stage === 'pk_vote' && vote) {
      if (turn) turn.textContent = `PK 投票：已投 ${vote.done}/${vote.total}（台下的人投台上的人）`;
      if ($('dayPkClose')) $('dayPkClose').hidden = false;
      if (tally) tally.textContent = rows.length ? rows.join(' · ') : '还没有票';
    } else if (stage === 'tie') {
      if (turn) turn.textContent = '平票：' + (state.tie || []).join('、') + ' 号';
      if ($('dayRevote')) $('dayRevote').hidden = false;
      if ($('dayNoExile')) $('dayNoExile').hidden = false;
      if (tally) tally.textContent = rows.join(' · ');
    } else if (stage === 'lastwords' && lw) {
      if (turn) turn.textContent = `${seatLabel(lw.seat)} 留遗言`;
      if ($('daySkipLW')) $('daySkipLW').hidden = false;
    } else if (stage === 'badge') {
      if (turn) turn.textContent = state.badge ? `${seatLabel(state.badge.from)} 正在交警徽` : '等警长交警徽';
      if ($('dayBadgeDestroy')) $('dayBadgeDestroy').hidden = false;
    }
    startDayTimer();
  }

  // 玩家端的白天面板：听谁发言、投谁、听谁遗言。
  function renderDay() {
    const panel = $('dayPanel');
    if (!panel) return;
    const stage = state.dayStage || '';
    const on = !!state.you && !!state.started && !!stage && !state.winner;
    panel.hidden = !on;
    if ($('votePass')) $('votePass').hidden = true;
    if (!on) {
      stopDayTimer();
      return;
    }

    const body = $('dayBody');
    const note = $('dayNote');
    body.replaceChildren();

    const sp = state.speech;
    const vote = state.vote;
    const lw = state.lastWords;
    const me = state.you.seat;

    // 轮到自己发言/留遗言时，多一个「我讲完了」：点一下直接跳下一位，不用等倒计时。
    const mineSpeaking =
      !!sp && (stage === 'speech' || stage === 'pk' || stage === 'sheriff_speech') && sp.seat === me;
    const mineLastWords = !!lw && stage === 'lastwords' && lw.seat === me;
    if ($('speechDone')) {
      $('speechDone').hidden = !(mineSpeaking || mineLastWords);
      $('speechDone').textContent = mineLastWords ? '我说完了，跳过' : '我讲完了';
    }

    // 画一个能点的座位按钮
    const addSeat = (seat, selected, pick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'voteseat' + (selected ? ' sel' : '');
      b.textContent = seatLabel(seat);
      b.addEventListener('click', () => pick(seat));
      body.appendChild(b);
    };

    if (stage === 'sheriff_signup') {
      $('dayTitle').textContent = '警长竞选';
      // 天亮先竞选、警徽落地后才公布死讯：夜里出局的人这时还算在场，
      // 服务端用 youCanRun 告诉客户端能不能点「上警」。
      if (state.youCanRun) {
        note.textContent = state.youRun ? '你已经在警上了，等大家投完。' : '想当警长就点「上警」。';
        addSeat(me, state.youRun, () => send({ type: 'sheriff', run: !state.youRun }));
      } else {
        note.textContent = '你已经出局，这一轮不能上警，等大家投完。';
      }
    } else if (stage === 'sheriff_speech' && sp) {
      $('dayTitle').textContent = sp.seat + ' 号上警发言';
      note.textContent = sp.seat === me ? '轮到你了。' : '听他说完，接着下一位。';
    } else if (stage === 'sheriff_vote' && vote) {
      $('dayTitle').textContent = '警长投票';
      if (state.youRun) {
        note.textContent = '你上警了，这一轮不能投票，等结果。';
      } else if (state.you && state.you.alive === false) {
        note.textContent = '你已经出局，这一轮不能投票，等结果。';
      } else {
        note.textContent = `选出这一局的警长（警长票 1.5 倍）。已投 ${vote.done}/${vote.total}。`;
        for (const seat of vote.seats) addSeat(seat, vote.mine === seat, (s) => send({ type: 'vote', seat: s }));
        if ($('votePass')) $('votePass').hidden = false;
      }
    } else if (stage === 'sheriff_tie') {
      $('dayTitle').textContent = '警长平票';
      note.textContent = '等主机决定：再投一轮，还是这一局不要警长。';
    } else if (stage === 'speech' && sp) {
      $('dayTitle').textContent = sp.seat + ' 号发言';
      note.textContent = sp.seat === me ? '轮到你了。' : '他说完会自动轮到下一位。';
    } else if (stage === 'vote' && vote) {
      $('dayTitle').textContent = '投票';
      note.textContent = `已投 ${vote.done}/${vote.total}。可以改，都投完自动结算。`;
      for (const seat of vote.seats) {
        if (seat === me) continue;
        addSeat(seat, vote.mine === seat, (s) => send({ type: 'vote', seat: s }));
      }
      if (vote.mine === 0) note.textContent += '你还没投。';
      if ($('votePass')) $('votePass').hidden = false;
    } else if (stage === 'pk' && sp) {
      const list = (state.pk && state.pk.seats) || [];
      $('dayTitle').textContent = 'PK 台';
      note.textContent = `${list.join('、')} 号平票，正在 PK 发言${sp.seat === me ? '，轮到你了。' : '。'}`;
    } else if (stage === 'pk_vote' && vote) {
      const onStage = ((state.pk && state.pk.seats) || []).includes(me);
      $('dayTitle').textContent = 'PK 投票';
      if (onStage) {
        note.textContent = '你在 PK 台上，这一轮不能投票。';
      } else {
        note.textContent = '只投平票的人，台下的人投。';
        for (const seat of vote.seats) addSeat(seat, vote.mine === seat, (s) => send({ type: 'vote', seat: s }));
        if ($('votePass')) $('votePass').hidden = false;
      }
    } else if (stage === 'lastwords' && lw) {
      $('dayTitle').textContent = lw.seat + ' 号留遗言';
      note.textContent = lw.seat === me ? '你出局了，把想说的说完。' : '听他说完。';
    } else if (stage === 'tie') {
      $('dayTitle').textContent = '平票';
      note.textContent = '等主机决定：再投一轮，还是今天不放逐。';
    } else if (stage === 'badge') {
      $('dayTitle').textContent = '警徽移交';
      const left = state.badge && state.badge.until ? Math.max(0, Math.ceil((state.badge.until - clockNow()) / 1000)) : 0;
      if (state.badge && state.badge.from === me) {
        note.textContent = left > 0 ? `你是警长，点一个人把警徽交给他（${left} 秒不接就作废）。` : '你是警长，点一个人把警徽交给他。';
        for (const seat of state.badge.seats) addSeat(seat, false, (s) => send({ type: 'badge', seat: s }));
      } else {
        note.textContent = state.badge
          ? `${state.badge.from} 号正在决定警徽交给谁${left > 0 ? `（${left} 秒）` : ''}。`
          : '等警长交警徽。';
      }
    }
    startDayTimer();
  }

  // ---------- 恐惧提示 / 我的操作 ----------

  // 恐惧提示是常驻横幅：快照每次都带，锁屏回来也还在。
  function renderNotice() {
    const bar = $('noticeBar');
    if (!bar) return;
    const list = (state && state.notice) || [];
    if (!list.length) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    bar.hidden = false;
    bar.replaceChildren(
      ...list.map((n) => {
        const el = document.createElement('div');
        // gun = 出局后能不能开枪，out = 出局了但没有可发动的技能，都给独立配色，
        // 别再跟"被恐惧"混成一个颜色。
        const cls = n.kind === 'wolfstop' ? 'stop' : n.kind === 'gun' ? 'gun' : n.kind === 'out' ? 'out' : 'fear';
        el.className = 'noticeitem ' + cls;
        el.textContent = n.text;
        return el;
      })
    );
  }

  function opWhat(o) {
    const parts = [];
    if (o.seats && o.seats.length) parts.push(o.seats.map((s) => s + ' 号').join('、'));
    if (o.result) parts.push('→ ' + o.result);
    if (o.note) parts.push('（' + o.note + '）');
    return parts.join(' ');
  }

  // 「对局进程」是公开结果：谁在第几夜/第几天出局、平安夜、警长、自爆。
  // 服务端给所有人的都是同一份，不含死因；私密结果在「我的操作」里。
  function renderTimeline() {
    const panel = $('timelinePanel');
    if (!panel) return;
    const list = (state && state.timeline) || [];
    panel.hidden = !list.length;
    if (panel.hidden) {
      const body = $('timelineBody');
      if (body) body.replaceChildren();
      return;
    }
    const body = $('timelineBody');
    if (!body) return;
    const groups = [];
    const byKey = new Map();
    for (const ev of list) {
      const key = ev.night ? 'n' + ev.night : ev.day ? 'd' + ev.day : 'x';
      let g = byKey.get(key);
      if (!g) {
        g = {
          when: ev.night ? '第 ' + ev.night + ' 夜' : ev.day ? '第 ' + ev.day + ' 天' : '',
          rows: []
        };
        byKey.set(key, g);
        groups.push(g);
      }
      g.rows.push(ev);
    }
    body.replaceChildren(
      ...groups.map((g) => {
        const wrap = document.createElement('div');
        wrap.className = 'tlgroup';
        const head = document.createElement('div');
        head.className = 'tlwhen';
        head.textContent = g.when;
        wrap.appendChild(head);
        for (const ev of g.rows) {
          const row = document.createElement('div');
          row.className = 'tlrow ' + (ev.kind || '');
          row.textContent = ev.text || '';
          wrap.appendChild(row);
        }
        return wrap;
      })
    );
  }

  // 「我的操作」只来自自己的快照，别人和主机都拿不到。
  // 局终再补一行结果，让这张流水自己收尾，不用回头翻别处。
  function renderMyOps() {
    const panel = $('opsPanel');
    if (!panel) return;
    const list = (state && state.ops) || [];
    panel.hidden = !list.length && !state.winner;
    if (panel.hidden) return;
    if ($('opsHint')) $('opsHint').textContent = list.length ? list.length + ' 条 · 只有你看得见' : '私密 · 只有你看得见';
    const body = $('opsBody');
    if (!body) return;
    body.replaceChildren(
      ...list.map((o) => {
        const row = document.createElement('div');
        row.className = 'opsrow';
        const when = o.night ? '第 ' + o.night + ' 夜' : o.day ? '第 ' + o.day + ' 天' : '';
        row.innerHTML =
          '<span class="opswhen">' + esc(when) + '</span>' +
          '<b>' + esc(o.name || '') + '</b>' +
          '<span class="opswhat">' + esc(opWhat(o)) + '</span>';
        return row;
      })
    );
    if (state.winner) {
      const end = document.createElement('div');
      end.className = 'opsresult';
      end.textContent = '本局结束 · ' + state.winner;
      body.appendChild(end);
    }
  }

  // ---------- 主机：实时操作过程记录 ----------

  // 服务端只把 hostLog 发给主机；这里按第几夜/第几天分组，
  // 局中每次快照都重画，不等复盘文件。
  function renderHostLog() {
    const panel = $('hostLogPanel');
    if (!panel) return;
    const log = state && state.hostLog;
    panel.hidden = !log;
    const body = $('hostLogBody');
    if (!body) return;
    if (!log) {
      body.replaceChildren();
      return;
    }

    const seatBy = new Map();
    for (const s of log.seats || []) seatBy.set(s.seat, s);
    const nickOf = (seat) => {
      const s = seatBy.get(seat);
      return seat + ' 号' + (s && s.nick ? ' ' + s.nick : '');
    };
    const roleOf = (seat) => {
      const s = seatBy.get(seat);
      return s && s.role ? s.role : '';
    };
    const who = (seat) => nickOf(seat) + (roleOf(seat) ? '（' + roleOf(seat) + '）' : '');
    const stageName = (stage) => {
      if (stage === 'sheriff') return '警长投票';
      if (stage === 'pk') return 'PK 投票';
      if (stage === 'vote') return '放逐投票';
      return stage || '投票';
    };
    const opText = (o) => {
      const parts = [];
      const seats = o.seats || [];
      const selfBlow = String(o.name || '').includes('自爆') && seats.length === 1 && seats[0] === o.seat;
      if (seats.length && !selfBlow) parts.push(seats.map((s) => s + ' 号').join('、'));
      if (o.result) parts.push('→ ' + o.result);
      if (o.note) parts.push('（' + o.note + '）');
      if (o.cause) parts.push('[' + o.cause + ']');
      return parts.length ? String(o.name || '') + ' ' + parts.join(' ') : String(o.name || '');
    };

    const groups = new Map();
    const group = (key, when) => {
      let g = groups.get(key);
      if (!g) {
        g = { key: key, when: when, ops: [], votes: [], deaths: [], events: [] };
        groups.set(key, g);
      }
      return g;
    };
    const addOp = (o) => {
      if (String(o.skill || '').startsWith('vote.')) return;
      if (o.night) group('n' + o.night, '第 ' + o.night + ' 夜').ops.push(o);
      else if (o.day) group('d' + o.day, '第 ' + o.day + ' 天').ops.push(o);
    };
    for (const o of log.ops || []) addOp(o);

    for (const v of log.votes || []) {
      if (!v.day) continue;
      group('d' + v.day, '第 ' + v.day + ' 天').votes.push(v);
    }
    for (const line of log.sheriff || []) {
      const m = /^第\s*(\d+)\s*天[：:]\s*(.+)$/.exec(line);
      if (m) group('d' + Number(m[1]), '第 ' + m[1] + ' 天').events.push(m[2]);
    }

    for (const s of log.seats || []) {
      if (s.alive || !s.deathDay) continue;
      const key = (s.period === 'night' ? 'n' : 'd') + s.deathDay;
      const when = (s.period === 'night' ? '第 ' + s.deathDay + ' 夜' : '第 ' + s.deathDay + ' 天');
      group(key, when).deaths.push(s);
    }

    const nightNow = Number(log.night) || 0;
    // 当前这一夜/这一天即使还没人操作，也先占一个标题，显示“等待操作…”。
    if (!state.winner && nightNow > 0) {
      group('n' + nightNow, '第 ' + nightNow + ' 夜');
      if (state.day) group('d' + nightNow, '第 ' + nightNow + ' 天');
    }
    let maxNight = nightNow;
    let maxDay = nightNow;
    for (const g of groups.values()) {
      const n = Number(g.key.slice(1)) || 0;
      if (g.key[0] === 'n') maxNight = Math.max(maxNight, n);
      else maxDay = Math.max(maxDay, n);
    }
    const total = Math.max(maxNight, maxDay, 1);
    const order = [];
    for (let n = 1; n <= total; n++) {
      order.push('n' + n);
      const dayDone = n < nightNow || !!state.winner || (n === nightNow && !!state.day);
      if (dayDone || groups.has('d' + n)) order.push('d' + n);
    }

    const nodes = [];
    for (const key of order) {
      const g = groups.get(key);
      if (!g) continue;
      const isNight = key[0] === 'n';
      const current = !state.winner && n0(key) === nightNow && (isNight ? !state.day : !!state.day);
      const hasAny = g.ops.length || g.votes.length || g.deaths.length || g.events.length;
      if (!hasAny && !current) continue;

      const wrap = document.createElement('div');
      wrap.className = 'tlgroup';
      const head = document.createElement('div');
      head.className = 'tlwhen';
      head.textContent = g.when + (current ? ' · 进行中' : '');
      wrap.appendChild(head);

      const row = (cls, text) => {
        const el = document.createElement('div');
        el.className = 'tlrow ' + cls;
        el.textContent = text;
        wrap.appendChild(el);
      };

      const ops = g.ops.slice().sort((a, b) => (a.seat || 0) - (b.seat || 0));
      for (const o of ops) {
        row('op', who(o.seat) + '：' + opText(o));
      }
      for (const ev of g.events) row('sheriff', '警徽：' + ev);
      for (const v of g.votes) {
        const line = nickOf(v.voter) + ' → ' + (v.target ? nickOf(v.target) : '弃票') +
          (v.weight && v.weight !== 1 ? '（' + v.weight + ' 票）' : '');
        row('vote', line);
      }
      if (g.votes.length) {
        const count = new Map();
        for (const v of g.votes) count.set(v.target || 0, (count.get(v.target || 0) || 0) + (v.weight || 0));
        const tally = [...count.entries()]
          .sort((a, b) => b[1] - a[1] || a[0] - b[0])
          .map(([seat, weight]) => (seat ? nickOf(seat) + ' ' + weight + ' 票' : '弃票 ' + weight + ' 票'))
          .join('；');
        row('tally', '计票：' + tally);
      }
      for (const d of g.deaths) {
        row('death', who(d.seat) + '出局' + (d.cause ? '：' + d.cause : ''));
      }
      if (isNight && !g.deaths.length && g.ops.length && !current) {
        row('peace', '平安夜，无人出局');
      }
      if (!isNight && !g.deaths.length && g.votes.length && !current) {
        row('peace', '本日无人出局');
      }
      if (!hasAny && current) row('muted', '等待操作…');
      nodes.push(wrap);
    }
    body.replaceChildren(...nodes);
  }

  function n0(key) {
    return Number(String(key).slice(1)) || 0;
  }

  // ---------- 局终复盘 ----------

  function renderReview() {
    const panel = $('reviewPanel');
    if (!panel) return;
    const rev = state.review;
    panel.hidden = !rev;
    const fileLink = $('reviewFile');
    if (fileLink) {
      const href = (state && state.reviewFile) || '';
      fileLink.hidden = !href;
      if (href && !web) fileLink.href = href;
      if (web) $('reviewMD').hidden = !href;
    }
    if (!rev) return;
    const body = $('reviewBody');
    if (!body) return;
    body.replaceChildren();

    const table = document.createElement('div');
    table.className = 'reviewtable';
    for (const r of rev.seats || []) {
      const row = document.createElement('div');
      row.className = 'reviewrow';
      const camp = r.camp === '狼人' ? 'wolf' : r.camp === '第三方' ? 'third' : 'god';
      // 主机看死因；玩家端服务端没发 cause，只拼出"第 2 夜出局 / 第 3 天出局"。
      const death = r.alive
        ? '存活'
        : r.cause
          ? r.cause + ' · 第 ' + (r.deathDay || '?') + ' 天'
          : '第 ' + (r.deathDay || '?') + (r.period === 'night' ? ' 夜' : ' 天') + '出局';
      row.innerHTML =
        '<b>' + r.seat + ' 号</b>' +
        '<span class="rname">' + esc(r.nick || '') + '</span>' +
        '<em class="c-' + camp + '">' + esc(r.role || '?') + '</em>' +
        '<span class="rdeath">' + esc(death) + '</span>';
      table.appendChild(row);
    }
    body.appendChild(table);

    if (rev.sheriff && rev.sheriff.length) {
      const t = document.createElement('div');
      t.className = 'reviewlog';
      t.textContent = '警徽　' + rev.sheriff.join('；');
      body.appendChild(t);
    }

    if (rev.votes && rev.votes.length) {
      const byDay = new Map();
      for (const v of rev.votes) {
        if (!byDay.has(v.day)) byDay.set(v.day, []);
        byDay.get(v.day).push(v);
      }
      const lines = [];
      for (const day of [...byDay.keys()].sort((a, b) => a - b)) {
        const parts = byDay.get(day).map((v) =>
          v.voter + '→' + (v.target ? v.target : '弃') + (v.weight > 1 ? '(' + v.weight + ')' : ''));
        lines.push('第 ' + day + ' 天：' + parts.join('　'));
      }
      const t = document.createElement('div');
      t.className = 'reviewlog';
      t.textContent = '投票　' + lines.join('　');
      body.appendChild(t);
    }
  }

  // ---------- 主机：身份构成编辑器 ----------

  function compTotal() {
    return Object.keys(comp || {}).reduce((n, k) => n + (comp[k] || 0), 0);
  }

  function compValid() {
    const total = compTotal();
    if (total < 2) return false;
    let wolves = 0;
    for (const r of roles) {
      if (r.camp === 'wolf') wolves += comp[r.key] || 0;
    }
    return wolves > 0;
  }

  function sendComp() {
    if (!compValid()) {
      err('至少要有一个狼人，而且合计不少于 2 人');
      return;
    }
    err('');
    send({ type: 'comp', comp: comp });
  }

  function renderComp() {
    const wrap = $('compRows');
    if (!wrap) return;
    const locked = !!state && state.dealt;

    wrap.replaceChildren(
      ...roles.map((r) => {
        const n = comp[r.key] || 0;
        const row = document.createElement('div');
        row.className = 'comprow' + (n > 0 ? ' on' : '');

        const name = document.createElement('span');
        name.className = 'compname c-' + campKey(r);
        name.textContent = r.name;

        const minus = document.createElement('button');
        minus.type = 'button';
        minus.className = 'step';
        minus.textContent = '−';
        minus.setAttribute('aria-label', '减少' + r.name);
        minus.disabled = locked || n <= 0;
        minus.addEventListener('click', () => {
          comp[r.key] = Math.max(0, n - 1);
          saveComp(comp);
          sendComp();
          renderComp();
        });

        const num = document.createElement('b');
        num.className = 'compnum';
        num.textContent = String(n);

        const plus = document.createElement('button');
        plus.type = 'button';
        plus.className = 'step';
        plus.textContent = '+';
        plus.setAttribute('aria-label', '增加' + r.name);
        plus.disabled = locked;
        plus.addEventListener('click', () => {
          comp[r.key] = n + 1;
          saveComp(comp);
          sendComp();
          renderComp();
        });

        row.append(name, minus, num, plus);
        return row;
      })
    );

    const total = compTotal();
    if ($('compTotal')) $('compTotal').textContent = String(total);
    if ($('compSummary')) $('compSummary').textContent = summaryOf(comp);

    const picker = $('boardSelect');
    if (picker) {
      if (picker.options.length !== boards.length + 1) {
        picker.replaceChildren(new Option('自定义阵容', ''),
          ...boards.map((b, i) => new Option(b.name + ' · ' + b.counts, String(i))));
        picker.onchange = () => {
          if (picker.value === '') {
            $('customRoles').open = true;
            return;
          }
          saveComp(Object.assign({}, boards[Number(picker.value)].roles));
          sendComp();
          renderComp();
        };
      }
      const selected = boards.findIndex((b) => roles.every((r) => (b.roles[r.key] || 0) === (comp[r.key] || 0)));
      picker.value = selected < 0 ? '' : String(selected);
      picker.disabled = locked;
      if (state) renderOps();
      return;
    }
    const box = $('presets');
    if (box) {
      box.replaceChildren(
        ...boards.map((b) => {
          const el = document.createElement('button');
          el.type = 'button';
          el.className = 'preset';
          el.disabled = locked;
          el.innerHTML = '<b>' + esc(b.name) + '</b><span>' + esc(b.counts) + '</span>';
          el.addEventListener('click', () => {
            saveComp(Object.assign({}, b.roles));
            sendComp();
            renderComp();
          });
          return el;
        })
      );
    }
  }

  function summaryOf(map) {
    let wolves = 0, gods = 0, vills = 0, third = 0, other = 0;
    for (const r of roles) {
      const n = map[r.key] || 0;
      if (!n) continue;
      if (r.camp === 'wolf') wolves += n;
      else if (r.camp === 'third') third += n;
      else if (r.class === 'god') gods += n;
      else if (r.class === 'villager') vills += n;
      else other += n;
    }
    let out = `${wolves} 狼 · ${gods} 神 · ${vills} 民`;
    if (third) out += ` · ${third} 第三方`;
    if (other) out += ` · ${other} 特殊`;
    return out;
  }

  // 主机页顶部的两个入口：线下抽牌（玩家自己填）或系统随机发牌（程序按配比发）。
  function renderDealMode() {
    const wrap = $('dealModes');
    if (!wrap) return;
    const mode = state.dealMode || 'claim';
    for (const b of wrap.querySelectorAll('.dealopt')) {
      const on = b.dataset.mode === mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.disabled = !!state.dealt;
    }
  }

  function renderOps() {
    const pill = $('readyPill');
    const total = state.seats;
    const filled = state.claimed || 0;
    const seated = (state.players || []).length;
    const random = (state.dealMode || 'claim') === 'random';

    if (pill) {
      if (state.dealt) pill.textContent = random ? '系统随机发牌' : '已开局';
      else if (!total) pill.textContent = '还没配身份';
      else if (random) pill.textContent = `系统随机发牌 · 入座 ${seated} / ${total}`;
      else pill.textContent = `已填 ${filled} / ${total} · 入座 ${seated} / ${total}`;
    }

    // 随机发牌不用玩家填身份，人齐在线就能开；线下抽牌还得每个人都填过。
    const ready =
      !state.dealt &&
      (!web || (compValid() && total === compTotal() && (state.comp || []).every((v) => comp[v.key] === v.want))) &&
      total > 0 &&
      state.players.every((p) => p.online) &&
      state.players.length === total &&
      (random || filled === total);

    const start = $('startBtn');
    if (start) {
      start.hidden = state.dealt;
      start.disabled = !ready;
      start.textContent = total
        ? random
          ? `开局并随机发牌（${total} 人）`
          : `开局（${total} 人）`
        : '开局';
    }
    const reset = $('resetBtn');
    if (reset) reset.hidden = !state.dealt;
  }

  // ---------- 主机：身份总表 ----------

  function holdStart() {
    if (holdTimer) clearTimeout(holdTimer);
    const btn = $('revealBtn');
    if (btn) btn.classList.add('holding');
    holdTimer = setTimeout(() => {
      holdTimer = null;
      const secs = parseInt(($('revealSecs') && $('revealSecs').value) || '10', 10);
      send({ type: 'reveal', secs: secs });
    }, 900);
  }

  function holdCancel() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    const btn = $('revealBtn');
    if (btn) btn.classList.remove('holding');
  }

  function showReveal(m) {
    const list = $('revealList');
    if (!list) return;
    const rows = m.seats || [];
    if (!rows.length) {
      err(state.dealMode === 'random' ? '系统随机发牌：开局之后才能看身份总表' : '还没有人填身份');
      return;
    }
    list.replaceChildren(
      ...rows.map((r) => {
        const el = document.createElement('div');
        el.className = 'revealrow2';
        const role = r.role || {};
        el.innerHTML =
          '<b>' + r.seat + '号</b>' +
          '<span class="rn">' + esc(r.nick || '') + '</span>' +
          '<em class="c-' + campKey(role) + '">' + esc(role.name || '—') + '</em>';
        return el;
      })
    );
    const mask = $('revealMask');
    if (mask) mask.hidden = false;
    startRevealTimer(m.ttl || 10);
  }

  function startRevealTimer(secs) {
    stopRevealTimer();
    let left = secs;
    if ($('revealLeft')) $('revealLeft').textContent = left + ' 秒';
    if ($('revealPill')) $('revealPill').textContent = '显示中';
    revealTimer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        hideReveal();
        return;
      }
      if ($('revealLeft')) $('revealLeft').textContent = left + ' 秒';
    }, 1000);
  }

  function stopRevealTimer() {
    if (revealTimer) {
      clearInterval(revealTimer);
      revealTimer = null;
    }
  }

  function hideReveal() {
    stopRevealTimer();
    const mask = $('revealMask');
    if (mask) mask.hidden = true;
    const list = $('revealList');
    if (list) list.replaceChildren();
    if ($('revealPill')) $('revealPill').textContent = '按住才能看';
  }

  // ---------- 暂停 ----------

  function renderPause() {
    const bar = $('pauseBar');
    if (!bar) return;
    const text = $('pauseText');
    const btn = $('pauseBtn');
    // 收起时顺手把占位也撤掉，别让页面一直空着一截。
    const hide = () => {
      bar.hidden = true;
      bar.classList.remove('paused');
    };

    if (!state.started || state.winner) {
      hide();
      return;
    }
    if (!state.you && P !== 'host') {
      hide();
      return;
    }
    bar.hidden = false;
    // 顶栏里只占一颗小按钮：平时就是「暂停」，真停下来了才补一句短说明。
    bar.classList.toggle('paused', !!state.paused);
    if (state.paused) {
      const mine = P === 'host' ? state.pausedBy === -1 : !!(state.you && state.you.seat === state.pausedBy);
      text.textContent = mine ? '你暂停了' : (state.pausedName || '有人') + ' 暂停了';
      btn.hidden = !(mine || P === 'host');
      btn.textContent = '继续';
      btn.dataset.act = 'resume';
    } else {
      text.textContent = '';
      btn.hidden = false;
      btn.textContent = '暂停';
      btn.dataset.act = 'pause';
    }
  }

  // ---------- 玩家 ----------

  function renderPlayer() {
    const joined = !!state.you;
    if ($('joinView')) $('joinView').hidden = joined;
    if ($('joinedView')) $('joinedView').hidden = !joined;
    if ($('phase')) $('phase').textContent = state.phase;

    if (joined) {
      $('mySeat').textContent = state.you.seat;
      $('myNick').textContent = state.you.nick;
      $('onlineCount').textContent = `在线 ${state.online} / ${state.seats}`;
      if ($('leaveBtn')) $('leaveBtn').hidden = !!state.dealt;
      renderStage();
      renderRole(state.you.role);
      renderDealNote();
      renderClaim();
      renderDayActs(state.you.role);
      renderDay();
      renderAsk();
      renderBoardBar();
      renderNotice();
      renderTimeline();
      renderMyOps();
      renderReview();
      renderPause();
    } else {
      if ($('code')) $('code').textContent = state.code;
      renderSeats(true);
      updateBtn();
    }
  }

  // 当前环节：服务端算好，整桌人看到的是同一条。
  // 只说"第几夜/第几天、谁在行动"，死因、身份归属这些私密信息不在这条里。
  function renderStage() {
    const bar = $('stageBar');
    if (!bar) return;
    const st = state.stage;
    const show = !!st && (state.started || state.dealt);
    bar.hidden = !show;
    if (!show) return;
    bar.className = 'stagebar stage-' + (st.key || 'wait');
    if ($('stageLabel')) $('stageLabel').textContent = st.label || '—';
    paintStageLeft();
    if ($('stageDetail')) {
      $('stageDetail').textContent = st.detail || '';
      $('stageDetail').hidden = !st.detail;
    }
  }

  // 系统随机发牌时，开局前玩家什么都不用填，只需要知道等主机开局。
  function renderDealNote() {
    const el = $('dealNote');
    if (!el) return;
    el.hidden = !((state.dealMode || 'claim') === 'random' && state.you && !state.dealt);
  }

  function renderRole(role) {
    const card = $('roleCard');
    if (!card) return;
    card.hidden = !role;
    if (!role) {
      roleOpen = false;
      roleDealt = false;
      guideOpen = false;
      renderGuide(null);
      if ($('myStatus')) {
        $('myStatus').textContent = state.dealt
          ? '这局已经开始了，你没有填身份'
          : state.dealMode === 'random'
            ? '本局由系统随机发牌，等主机开局'
            : '已加入。抽到什么身份，就在下面点一下';
      }
      return;
    }

    // 一局一张牌：刚发牌、换座位、重开一局，都自动盖回去。
    // 盖住时真实身份根本不写进 DOM，旁边的人瞄一眼也看不到。
    if (state.dealt !== roleDealt) {
      roleDealt = state.dealt;
      roleOpen = false;
    }
    if (state.you && state.you.seat !== roleSeat) {
      roleSeat = state.you.seat;
      roleOpen = false;
    }
    // 结算之后身份本来就公开了，不用再盖着，方便回头翻技能说明。
    const over = !!state.winner;
    const masked = !!state.dealt && !roleOpen && !over;

    card.classList.toggle('masked', masked);
    $('roleName').textContent = masked ? '身份已盖住' : role.name;
    const camp = $('roleCamp');
    if (camp) {
      camp.hidden = masked;
      camp.textContent = masked ? '' : campName(role);
      camp.className = 'camp c-' + campKey(role);
    }
    $('roleDesc').textContent = masked
      ? '确认旁边没人，再点下面的按钮看自己的身份。'
      : role.desc;

    const toggle = $('roleToggle');
    if (toggle) {
      toggle.hidden = !state.dealt || over;
      toggle.textContent = masked ? '查看身份' : '收起身份';
    }

    // 技能说明只在身份露出来的时候才给按，不然等于绕过“盖住”。
    const gbtn = $('roleGuide');
    if (gbtn) gbtn.hidden = masked;
    if (masked) guideOpen = false;
    renderGuide(guideOpen && !masked ? role : null);

    if ($('myStatus')) {
      $('myStatus').textContent = !state.dealt
        ? '你填的是这个身份，开局前还能改'
        : masked
          ? '身份已盖住，点「查看身份」'
          : '这是你的身份，别给旁边的人看';
    }
  }

  // 「技能说明」：把身份卡上说不完的东西一次摆出来，开着就一直留着，
  // 开局前、发言中、出局后都能翻，只有本人按「关闭」才收起。
  function renderGuide(role) {
    const mask = $('guideMask');
    if (!mask) return;
    mask.hidden = !role;
    document.body.classList.toggle('guide-open', !!role);
    if (!role) return;

    $('guideName').textContent = role.name || '—';
    const camp = $('guideCamp');
    camp.textContent = campName(role);
    camp.className = 'camp c-' + campKey(role);
    $('guideMeta').textContent = [classLabel(role), campName(role)].filter(Boolean).join(' · ');
    $('guideDesc').textContent = role.desc || '';

    const skills = role.skills || [];
    $('guideEmpty').hidden = skills.length > 0;
    const list = $('guideSkills');
    list.innerHTML = '';
    skills.forEach((s) => {
      const item = document.createElement('div');
      item.className = 'gskill';
      const head = document.createElement('div');
      head.className = 'gshead';
      const nm = document.createElement('b');
      nm.textContent = s.name || '';
      const tag = document.createElement('span');
      tag.className = 'gstag ' + (s.kind || 'passive');
      tag.textContent = s.kind === 'passive' ? '被动' : s.kind === 'day' ? '白天按' : '夜里按';
      head.append(nm, tag);
      item.append(head);
      if (s.timing) {
        const tm = document.createElement('div');
        tm.className = 'gswhen';
        tm.textContent = s.timing;
        item.append(tm);
      }
      if (s.desc) {
        const ds = document.createElement('div');
        ds.className = 'gsdesc';
        ds.textContent = s.desc;
        item.append(ds);
      }
      list.append(item);
    });
  }

  function closeGuide() {
    guideOpen = false;
    renderGuide(null);
  }

  // 开局前：每个玩家在自己手机上点自己抽到的身份。
  function renderClaim() {
    const panel = $('claimPanel');
    if (!panel) return;
    if ((state.dealMode || 'claim') === 'random') {
      panel.hidden = true;
      return;
    }
    if (state.dealt || !state.you) {
      panel.hidden = true;
      return;
    }
    const pool = state.pool || [];
    if (!pool.length) {
      panel.hidden = true;
      if ($('myStatus')) $('myStatus').textContent = '等主机先配好这一局的身份';
      return;
    }
    panel.hidden = false;

    const mine = state.you.role ? state.you.role.key : '';
    if (mine && claimSel !== mine) claimSel = mine;
    if ($('claimSub')) {
      $('claimSub').textContent = mine ? '已经填了，点别的可以改' : '按实体卡牌如实点';
    }
    if ($('claimClear')) $('claimClear').hidden = !mine;
    if ($('claimBtn')) {
      $('claimBtn').disabled = !claimSel || claimSel === mine;
      $('claimBtn').textContent = mine ? '改一下' : '确定';
    }

    const grid = $('claimGrid');
    grid.replaceChildren(
      ...pool.map((p) => {
        const left = p.left;
        const disabled = left <= 0 && p.key !== mine;
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'claimitem c-' + campKey(p) + (claimSel === p.key ? ' sel' : '') + (disabled ? ' full' : '');
        el.disabled = disabled;
        el.innerHTML =
          '<b>' + esc(p.name) + '</b>' +
          '<span>' + (disabled ? '已满' : '剩 ' + left) + '</span>';
        el.addEventListener('click', () => {
          claimSel = p.key;
          renderClaim();
        });
        return el;
      })
    );
  }

  // 白天的主动技能（自爆这类）。白天、没结束、本人还活着、身份带 DAY_ACTION 技能时才出现。
  // 自爆只开在警上发言和放逐发言两个环节，其余环节藏起来；骑士决斗等其他白天技能不受限。
  function renderDayActs(role) {
    const box = $('dayActs');
    if (!box) return;
    const stage = state.dayStage || '';
    const blowOpen = stage === 'speech' || stage === 'sheriff_speech';
    const acts = ((role && role.acts) || []).filter((a) => a.id.indexOf('blow') < 0 || blowOpen);
    if (!acts.length || !state.day || state.winner || state.busy) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    if (state.you && !state.you.alive) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    box.replaceChildren(
      ...acts.map((a) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'dayact';
        el.textContent = a.name;
        el.addEventListener('click', () => {
          const tip = a.id.indexOf('blow') >= 0 ? '现在就自爆？自爆会当场出局' : `发动「${a.name}」？`;
          if (!window.confirm(tip)) return;
          send({ type: 'blow', skill: a.id });
        });
        return el;
      })
    );
  }

  // ---------- 轮到你选人 ----------

  function renderAsk() {
    const panel = $('askPanel');
    if (!panel) return;
    const a = state && state.ask;
    const seats = a && Array.isArray(a.seats) ? a.seats : [];
    const key = a ? [a.seat, a.skill, a.label, seats.join(',')].join('|') : '';
    if (key !== askKey) {
      askKey = key;
      askSel = [];
    }

    if (!a) {
      panel.hidden = true;
      stopAskTimer();
      return;
    }
    panel.hidden = false;
    if ($('askLabel')) $('askLabel').textContent = a.label;
    if ($('askNote')) {
      $('askNote').hidden = !a.note;
      $('askNote').textContent = a.note || '';
      $('askNote').classList.toggle('bad', !!a.note && a.note.indexOf('不能') >= 0);
    }
    if ($('askPass')) $('askPass').hidden = !a.allowEmpty || a.count === 0;
    if ($('askOk')) {
      $('askOk').hidden = a.count > 0 && a.count <= 1;
      $('askOk').textContent = a.count === 0 ? (a.confirm || '确认') : '确定';
      $('askOk').disabled = a.count > 0 && askSel.length !== a.count;
    }

    const grid = $('askGrid');
    grid.replaceChildren(
      ...seats.map((seat) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'askseat' + (askSel.includes(seat) ? ' sel' : '');
        el.textContent = String(seat);
        el.addEventListener('click', () => {
          const i = askSel.indexOf(seat);
          if (i >= 0) {
            askSel.splice(i, 1);
          } else {
            if (askSel.length >= a.count) askSel.shift();
            askSel.push(seat);
          }
          if (a.count === 1 && askSel.length === 1) {
            submitAsk(a);
            return;
          }
          renderAsk();
        });
        return el;
      })
    );

    startAskTimer(a);
  }

  function submitAsk(a) {
    const picks = askSel.slice(0, a.count);
    send({ type: 'act', picks });
    askSel = [];
    askKey = '';
    const panel = $('askPanel');
    if (panel) panel.hidden = true;
    stopAskTimer();
    if ($('myStatus')) $('myStatus').textContent = '已提交，等天亮';
  }

  function startAskTimer(a) {
    stopAskTimer();
    const tick = () => {
      const el = $('askLeft');
      if (!el || !state || !state.ask) return;
      // 跟顶栏一样用 ceil：同一个截止时间，两边显示同一秒。
      const left = Math.max(0, Math.ceil((a.deadline - clockNow()) / 1000));
      el.textContent = left + 's';
    };
    tick();
    askTimer = setInterval(tick, 500);
  }

  function stopAskTimer() {
    if (askTimer) {
      clearInterval(askTimer);
      askTimer = null;
    }
  }

  function renderBoardBar() {
    const panel = $('boardPanel');
    if (!panel) return;
    panel.hidden = !state.started;
    if (!state.started) return;
    if ($('deadList')) $('deadList').textContent = publicDeadText();
    const win = $('winLine');
    if (win) {
      win.hidden = !state.winner;
      win.textContent = state.winner || '';
    }
  }

  // canKick：主机页专用。开局前和一局结束后可以点座位角上的 × 把人请出去；
  // 局中不给这个入口（服务端也会拒），免得座位和引擎里的结算对不上。
  function renderSeats(interactive, canExile, canKick) {
    const grid = $('seatGrid');
    if (!grid || !state) return;
    const by = new Map(state.players.map((p) => [p.seat, p]));
    const frag = document.createDocumentFragment();

    for (let i = 1; i <= state.seats; i++) {
      const p = by.get(i);
      const dead = !!p && p.alive === false;
      const el = document.createElement(interactive && !p ? 'button' : 'div');
      el.className = 'seat ' + (p ? (p.online ? 'on' : 'off') : 'free') + (dead ? ' dead' : '');
      if (interactive && !p) {
        el.type = 'button';
        el.setAttribute('aria-label', `选择 ${i} 号座位`);
        el.setAttribute('aria-pressed', String(pendingSeat === i));
      }
      if (state.you && state.you.seat === i) el.classList.add('mine');
      if (pendingSeat === i) el.classList.add('sel');
      const marks = [];
      if (p && p.claimed) marks.push('<em class="tag ok">已填</em>');
      if (p && !p.claimed && state.seats) {
        // 随机发牌时没人需要填，标“待发牌”更贴近实际。
        marks.push(state.dealMode === 'random'
          ? '<em class="tag wait">待发牌</em>'
          : '<em class="tag wait">待填</em>');
      }
      el.innerHTML =
        '<i class="dot"></i><b>' + i + '</b>' +
        '<span class="nick">' + (p ? esc(p.nick) : '空位') + '</span>' + marks.join('');

      if (canKick && p) {
        el.classList.add('can-kick');
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'kick';
        x.title = `把 ${i} 号请出去`;
        x.setAttribute('aria-label', `把 ${i} 号请出去`);
        x.textContent = '×';
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!window.confirm(`把 ${i} 号（${p.nick}）请出房间？他自己还能重新扫码进来。`)) return;
          send({ type: 'kick', seat: i });
        });
        el.appendChild(x);
      }

      if (interactive && !p) {
        el.addEventListener('click', () => {
          pendingSeat = i;
          err('');
          renderSeats(true);
          updateBtn();
        });
      } else if (canExile && p && p.alive && !state.busy && !state.winner) {
        el.classList.add('clickable');
        el.addEventListener('click', () => {
          if (!window.confirm(`把 ${i} 号（${p.nick}）放逐？`)) return;
          send({ type: 'exile', seat: i });
        });
      }
      frag.appendChild(el);
    }
    grid.replaceChildren(frag);
  }

  function updateBtn() {
    const b = $('joinBtn');
    if (!b) return;
    b.disabled = !pendingSeat;
    b.textContent = pendingSeat ? `坐 ${pendingSeat} 号` : '选一个空位';
  }

  function err(msg) {
    const a = $('err');
    const b = $('hostErr');
    const c = $('claimErr');
    if (a) a.textContent = msg || '';
    if (b) b.textContent = msg || '';
    if (c) c.textContent = msg || '';
  }

  // ---------- 交互 ----------

  if (P === 'host') {
    // 两个发牌入口：点一下就切过去，服务端锁定到开局为止。
    for (const btn of [$('dealClaim'), $('dealRandom')]) {
      if (!btn) continue;
      btn.addEventListener('click', () => {
        if (!send({ type: 'deal', mode: btn.dataset.mode })) err('还没连上主机端口');
      });
    }

    const start = $('startBtn');
    if (start) {
      start.addEventListener('click', () => {
        if (!send({ type: 'start' })) err('还没连上主机端口');
      });
    }
    const reset = $('resetBtn');
    if (reset) {
      reset.addEventListener('click', () => {
        if (!window.confirm('重置会清掉这一局每个人填的身份，身份配比留着。确定？')) return;
        send({ type: 'reset' });
      });
    }
    const night = $('nightBtn');
    if (night) {
      night.addEventListener('click', () => {
        if (!send({ type: 'night' })) err('还没连上主机端口');
      });
    }

    const saveTimers = $('saveTimers');
    if (saveTimers) {
      saveTimers.addEventListener('click', () => {
        const speechSecs = parseInt(($('speechSecs') || {}).value, 10) || 0;
        const voteSecs = parseInt(($('voteSecs') || {}).value, 10) || 0;
        if (!send({ type: 'settings', speechSecs, voteSecs })) err('还没连上主机端口');
      });
    }

    // 白天各阶段的按钮，统一走 day 消息。
    const dayActions = {
      daySheriffClose: 'sheriff_close',
      daySheriffNext: 'sheriff_next',
      daySheriffSkip: 'sheriff_skip_speech',
      daySheriffCloseVote: 'sheriff_close_vote',
      daySheriffRevote: 'sheriff_revote',
      daySheriffNone: 'sheriff_none',
      dayNext: 'speech_next',
      daySkipSpeech: 'speech_skip',
      dayCloseVote: 'vote_close',
      dayPkNext: 'pk_next',
      dayPkSkip: 'pk_skip_speech',
      dayPkClose: 'pk_close_vote',
      dayRevote: 'vote_again',
      dayNoExile: 'no_exile',
      dayBadgeDestroy: 'badge_destroy',
      daySkipLW: 'lastwords_skip',
    };
    for (const id of Object.keys(dayActions)) {
      const b = $(id);
      if (!b) continue;
      b.addEventListener('click', () => send({ type: 'day', action: dayActions[id] }));
    }

    const rb = $('revealBtn');
    if (rb) {
      rb.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        holdStart();
      });
      rb.addEventListener('pointerup', holdCancel);
      rb.addEventListener('pointerleave', holdCancel);
      rb.addEventListener('pointercancel', holdCancel);
      rb.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    const mask = $('revealMask');
    if (mask) {
      mask.addEventListener('click', hideReveal);
    }
    const sel = $('revealSecs');
    if (sel) {
      sel.addEventListener('change', () => {
        send({ type: 'reveal', secs: parseInt(sel.value, 10) });
        hideReveal();
      });
    }
  }

  // 暂停条主机页也有（主持人按暂停 / 继续），所以这颗按钮不分身份，谁在页面上谁绑。
  const pauseBtn = $('pauseBtn');
  if (pauseBtn) {
    pauseBtn.addEventListener('click', () => send({ type: pauseBtn.dataset.act || 'pause' }));
  }

  if (P === 'player') {
    const btn = $('joinBtn');
    if (btn) {
      btn.addEventListener('click', () => {
        if (!pendingSeat) return;
        const nick = (($('nick') && $('nick').value) || '').trim();
        if (!send({ type: 'join', nick, seat: pendingSeat, room: ROOM })) err('还没连上主机，稍等');
      });
    }

    const claimBtn = $('claimBtn');
    if (claimBtn) {
      claimBtn.addEventListener('click', () => {
        if (!claimSel) return;
        err('');
        send({ type: 'claim', role: claimSel });
      });
    }
    const claimClear = $('claimClear');
    if (claimClear) {
      claimClear.addEventListener('click', () => {
        claimSel = '';
        send({ type: 'claim', role: '' });
      });
    }

    // 身份牌默认盖着，点一下展开、再点一下收起。
    const roleToggle = $('roleToggle');
    if (roleToggle) {
      roleToggle.addEventListener('click', () => {
        roleOpen = !roleOpen;
        render();
      });
    }

    // 「技能说明」：不 setTime、不自动关，本人想读多久读多久。
    const roleGuideBtn = $('roleGuide');
    if (roleGuideBtn) {
      roleGuideBtn.addEventListener('click', () => {
        guideOpen = true;
        renderGuide(state.you && state.you.role);
      });
    }
    const guideCloseBtn = $('guideClose');
    if (guideCloseBtn) guideCloseBtn.addEventListener('click', closeGuide);
    const guideMask = $('guideMask');
    if (guideMask) {
      guideMask.addEventListener('click', (e) => {
        if (e.target === guideMask) closeGuide();
      });
    }

    const ok = $('askOk');
    if (ok) {
      ok.addEventListener('click', () => {
        if (state && state.ask) submitAsk(state.ask);
      });
    }
    const pass = $('askPass');
    if (pass) {
      pass.addEventListener('click', () => {
        send({ type: 'act', picks: [] });
        askSel = [];
        askKey = '';
        stopAskTimer();
        if ($('askPanel')) $('askPanel').hidden = true;
      });
    }

    const votePass = $('votePass');
    if (votePass) {
      votePass.addEventListener('click', () => send({ type: 'vote', seat: 0 }));
    }

    const speechDone = $('speechDone');
    if (speechDone) {
      speechDone.addEventListener('click', () => send({ type: 'speechDone' }));
    }

    const leave = $('leaveBtn');
    if (leave) {
      leave.addEventListener('click', () => {
        send({ type: 'leave' });
        saveMe(null);
        pendingSeat = 0;
        claimSel = '';
        err('');
        if (state) {
          state.you = null;
          render();
        }
      });
    }
  }

  // ---------- 回到前台：立刻重连 / 补心跳 ----------

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      hideReveal();
      return;
    }
    if (!ws || ws.readyState !== 1) {
      retry = 0;
      connect();
    } else {
      send({ type: 'ping' });
    }
  });

  window.addEventListener('blur', hideReveal);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && guideOpen) closeGuide();
  });

  window.addEventListener('online', () => {
    if (!ws || ws.readyState !== 1) {
      retry = 0;
      connect();
    }
  });

  window.addEventListener('pageshow', () => {
    if (!ws || ws.readyState !== 1) connect();
  });

  connect();
  setNet('wait');
})();
