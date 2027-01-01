// 法官语音（只挂在主机页）。
//
// 设计：不碰 app.js 的任何渲染逻辑，自己开一条 WebSocket 读快照，
// 按「舞台」的变化播报，串行排队、同一时刻只播一条。
//
//   stage.key = night   → 等待 X 操作中… → 播 begin_<x>.mp3；换下一个角色/天亮播 end_<x>.mp3
//   叫到的身份已经没人在场（ask.auto）→ 开场白完整播完，再等 3 秒补 end_<x>.mp3，
//                                  让场上的玩家听不出离场的是哪个身份
//   同一座位第二手/第三手操作 → 只有狼队刀人播 act_wolf；其它第二手技能
//                                  （毒药、交易、感染、查验、追刀、学习）不播，
//                                  避免听出某瓶药/某个技能是否还在
//   暂停                → 忽略快照，不播任何语音；恢复后也不重播
//   天黑结束            → 播 begin_night_end.mp3（天亮了）
//   天亮后              → 按公开时间线播 dead_N.mp3（昨晚谁死了）或 day_peace.mp3
//   dayStage 变化       → 播对应的 day_*.mp3
//   发言换人            → 播 seat_N.mp3 + ph_speak.mp3
//
// 另外还有一条「夜间背景音」，和上面的语音互不排队：
//
//   stage.key = night   → 循环播 /audio/night_bgm.mp3（2.5 秒淡入），天亮淡出 2.5 秒
//   法官语音在播       → 背景音压低到 42%，说完再抬回来，不抢人声
//   主机页右下角 🎵    → 可以单独关掉背景音（法官语音的开关是另一个）
//
// 音频文件都在 /audio/ 下，由 app/audio/gen_audio.py 生成或随仓库附带。
(function () {
  'use strict';

  if (document.body.dataset.page !== 'host') return;

  var DIR = window.WolfassignWeb ? './audio/' : '/audio/';
  var MUTE_KEY = 'wa.audio.mute';

  // 同一台电脑可能开着好几个主机页（一个投屏、一个自己看）。每条快照每个窗口
  // 都会收到，如果都放声音，同一句话就会叠着响好几遍。这里用 localStorage
  // 选一个“发声窗口”，其它窗口只跟着状态走、不出声；发声窗口关掉后，
  // 剩下的窗口会在几秒内自动接手。
  var LEADER_KEY = 'wa.audio.leader';
  var TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
  var LEADER_STALE = 5000;
  var leader = true;

  function readLeader() {
    try {
      var raw = localStorage.getItem(LEADER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function writeLeader(now) {
    try {
      localStorage.setItem(LEADER_KEY, JSON.stringify({ id: TAB_ID, at: now }));
    } catch (e) {}
  }

  function claimLeader() {
    var now = Date.now();
    var rec = readLeader();
    var was = leader;
    if (rec && rec.id !== TAB_ID && now - rec.at < LEADER_STALE) {
      leader = false;
      if (was) stopAll();
    } else {
      leader = true;
      writeLeader(now);
    }
    // 背景音也只跟一个窗口：发声窗口换了，音乐跟着过去，别两边一起响。
    if (was !== leader) bgmSync();
  }

  // 夜间角色中文名 → 音频前缀（与 lines.json 的 key 一一对应）。
  var ROLE_KEY = {
    狼人: 'wolf',
    预言家: 'seer',
    女巫: 'witch',
    猎人: 'hunter',
    守卫: 'guard',
    丘比特: 'cupid',
    摄梦人: 'dreamcatcher',
    乌鸦: 'crow',
    魔术师: 'magician',
    禁言长老: 'silence_elder',
    禁票长老: 'voteban_elder',
    吹笛者: 'piper',
    石像鬼: 'gargoyle',
    觉醒石像鬼: 'awakened_gargoyle',
    机械狼人: 'wolf_robot',
    机械狼: 'mech_wolf',
    狼巫: 'wolf_witch',
    狼美人: 'wolf_queen',
    梦魇: 'nightmare',
    噩梦之影: 'nightmare',
    猩红狼王: 'scarlet_wolf_king',
    蚀时狼妃: 'eclipse_wolf_queen',
    狼王: 'dark_wolf_king',
    纯白之女: 'pure_white',
    通灵师: 'psychic',
    灯影预言家: 'mirror_seer',
    酒鬼预言家: 'drunk_seer',
    混血儿: 'slacker',
    野孩子: 'wild_child',
    盗贼: 'thief',
    盗宝大师: 'treasure_master',
    影子: 'shadow',
    复仇者: 'avenger',
    毒师: 'poisoner',
    种狼: 'seed_wolf',
    隐狼: 'hidden_wolf',
    狼女孩: 'wolf_girl',
    恶魔: 'demon',
    黑蝙蝠: 'black_bat',
    邪恶商人: 'evil_merchant',
    大灰狼: 'big_bad_wolf',
    守墓人: 'gravekeeper',
    猎魔人: 'demon_hunter',
    潜行者: 'stalker',
    恶灵骑士: 'evil_knight',
    白狼王: 'white_wolf_king',
  };

  // 同一个座位第二手/第三手操作时，只有“狼队刀人”这一句公共提示。
  // 女巫毒药、交易、感染、查验、追刀、学习都不再单独出声，避免听出技能/药品还在。

  // dayStage 取值 → 音频 key（见 app/hub_day.go 的 stage* 常量）。
  var DAY_KEY = {
    speech: 'day_speech',
    vote: 'day_vote_start',
    pk: 'day_pk',
    pk_vote: 'day_pk_vote',
    tie: 'day_tie',
    lastwords: 'day_lastword',
    badge: 'day_badge',
    exiling: 'day_exile',
    sheriff_signup: 'day_sheriff_signup',
    sheriff_speech: 'day_sheriff_speech',
    sheriff_vote: 'day_sheriff_vote',
    sheriff_tie: 'day_tie',
  };

  var queue = [];
  var playing = false;
  var cur = null;
  var muted = false;
  try {
    muted = localStorage.getItem(MUTE_KEY) === '1';
  } catch (e) {}

  var prev = { stageKey: '', label: '', dayStage: '', speechSeat: 0, winner: '' };
  var nightRole = '';
  var nightAsk = '';
  var nightActed = {};
  // 人不在场的身份：开场白完整播完，再等 3 秒补一句闭眼。
  // 按“声音真的播完”计时，而不是按快照到达计时：前面可能还排着
  // 天黑请闭眼或上一个角色的语音，按快照计时会掐错。
  var nightClosed = {};
  var nightAutoPending = {};
  var autoTimer = null;
  var autoSafetyTimer = null;
  // 已经报过死讯的夜；天亮时等公开时间线出现本夜死讯后再报。
  var dawnAnnounced = 0;

  // ---------- 播放 ----------

  function play(key, done) {
    var a = new Audio(DIR + key + '.mp3');
    cur = a;
    a.onended = a.onerror = function () {
      cur = null;
      done();
    };
    a.volume = 1;
    var p = a.play();
    if (p && p.catch) {
      p.catch(function () {
        // 浏览器拦截自动播放：提示主机点一下页面。
        cur = null;
        hint();
        done();
      });
    }
  }

  // 人不在场的角色：完整播开场白，播完后等 3 秒，再自动切到闭眼。
  // 闭眼一开始就告诉服务端“这一手收尾了”，不必让服务端再猜 3 秒；
  // 闭眼本身仍走播放队列，所以会压在下一位角色的开场白前面。
  function playAuto(role, beginKey, seat, skill, done) {
    var endKey = 'end_' + (ROLE_KEY[role] || 'wolf');
    var a = new Audio(DIR + beginKey + '.mp3');
    var finished = false;
    cur = a;
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    if (autoSafetyTimer) {
      clearTimeout(autoSafetyTimer);
      autoSafetyTimer = null;
    }
    // 开场白正常结束（或加载失败）后，再等 3 秒才补闭眼。
    // 用独立的安全定时器兜底：某些浏览器/坏文件可能不触发 ended。
    function afterVoice() {
      if (finished) return;
      if (autoSafetyTimer) {
        clearTimeout(autoSafetyTimer);
        autoSafetyTimer = null;
      }
      if (autoTimer) clearTimeout(autoTimer);
      autoTimer = setTimeout(finish, 3000);
    }
    function finish() {
      if (finished) return;
      finished = true;
      if (autoTimer) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
      if (autoSafetyTimer) {
        clearTimeout(autoSafetyTimer);
        autoSafetyTimer = null;
      }
      try {
        a.pause();
      } catch (e) {}
      if (cur === a) cur = null;
      nightClosed[role] = true;
      delete nightAutoPending[role];
      if (nightRole === role) nightRole = '';
      reportAudioDone(seat, skill);
      // 闭眼也走队列：这一句播完，才轮到下一个角色。
      play(endKey, done);
    }
    autoSafetyTimer = setTimeout(afterVoice, 15000);
    a.onended = a.onerror = afterVoice;
    a.volume = 1;
    var p = a.play();
    if (p && p.catch) {
      p.catch(function () {
        if (finished) return;
        // 自动播放被拦时没有声音可等，直接收尾让服务端往下走。
        hint();
        finish();
      });
    }
  }

  // 告诉服务端：这一手不在场身份的闭眼已经开始播了。
  function reportAudioDone(seat, skill) {
    if (!leader || !seat || !skill) return;
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ type: 'audioDone', seat: seat, skill: skill }));
    } catch (e) {}
  }

  function pump() {
    if (playing) return;
    if (muted || !leader) {
      bgmDuck(false);
      return;
    }
    var item = queue.shift();
    if (!item) {
      bgmDuck(false);
      return;
    }
    playing = true;
    // 有话要播：背景音先压低，说完（队列空了）再抬回来。
    bgmDuck(true);
    var wait = item.delay || 0;
    setTimeout(function () {
      if (item.closeRole) {
        playAuto(item.closeRole, item.key, item.autoSeat, item.autoSkill, function () {
          playing = false;
          pump();
        });
        return;
      }
      play(item.key, function () {
        playing = false;
        pump();
      });
    }, wait);
  }

  function cue(key, delay) {
    if (!key || !leader) return;
    queue.push({ key: key, delay: delay || 0 });
    pump();
  }

  // 不在场角色的开场白：先占住“这个身份已经闭过眼”，
  // 万一这一手还没播完就天亮了，天亮时不会再补一遍闭眼。
  // seat/skill 是给服务端的回执对账用的：只认当前那一手。
  function cueAuto(role, beginKey, seat, skill) {
    if (!beginKey || !leader) return;
    nightAutoPending[role] = true;
    queue.push({ key: beginKey, closeRole: role, autoSeat: seat, autoSkill: skill });
    pump();
  }

  function stopAll() {
    queue.length = 0;
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
    if (autoSafetyTimer) {
      clearTimeout(autoSafetyTimer);
      autoSafetyTimer = null;
    }
    if (cur) {
      try {
        cur.pause();
      } catch (e) {}
      cur = null;
    }
    playing = false;
    bgmDuck(false);
  }

  // 一个角色的回合结束：补一句“请闭眼”，并记住已经闭过，
  // 天亮或换人时不再补第二遍。人不在场的角色由 playAuto 自己收尾，
  // 这里看到 pending 就跳过，避免闭眼重叠。
  function closeRole(role) {
    if (!role || nightClosed[role] || nightAutoPending[role]) return;
    nightClosed[role] = true;
    cue('end_' + (ROLE_KEY[role] || 'wolf'));
  }

  // ---------- 夜间背景音 ----------
  //
  // night_bgm.mp3 是 app/audio/make_night_bgm.py 用原曲剪出来的 38.22 秒环：原曲
  // 结尾有 6 秒淡出，直接用 <audio loop> 播就会每 49.5 秒「渐隐到底再突然重启」，
  // 所以按曲子 2.12 秒一拍的节奏，在 41.22 秒处接回开头，接缝落在两拍之间的
  // 低谷上，交叠的 3 秒也是在样本上算好了的。
  //
  // 播放用 Web Audio 的 AudioBufferSourceNode.loop：循环点是解码后的样本数，
  // 不会像 <audio loop> 那样在 MP3 帧边界上多出一小段空隙。
  var BGM_KEY = 'wa.audio.bgm';
  var BGM_VOL = 0.26;      // 平时音量；法官语音本身约 -14 dB，这里约 -26 dB
  var BGM_DUCK = 0.42;     // 播法官语音时压到 42%
  var BGM_FADE = 2.5;      // 进夜淡入
  var BGM_FADE_OUT = 2.5;  // 天亮淡出
  var BGM_DUCK_UNDO = 1.2; // 语音说完抬回来

  var bgmOn = true;
  try {
    bgmOn = localStorage.getItem(BGM_KEY) !== '0';
  } catch (e) {}

  var actx = null;
  var bgmBuf = null;
  var bgmLoading = false;
  var bgmWaiters = [];
  var bgmNode = null;
  var bgmGain = null;
  var bgmNight = false;
  var bgmDucked = false;
  var bgmHinted = false;

  function bgmApply(seconds) {
    if (!bgmGain || !actx) return;
    var g = bgmGain.gain;
    var t = actx.currentTime;
    var target = bgmDucked ? BGM_VOL * BGM_DUCK : BGM_VOL;
    try {
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(0, Math.min(g.value, BGM_VOL)), t);
      g.linearRampToValueAtTime(target, t + seconds);
    } catch (e) {}
  }

  function bgmShouldPlay() {
    return bgmOn && bgmNight && leader;
  }

  // 读一次文件就缓存住，后面的夜晚直接复用解码结果。
  function bgmLoad(then) {
    if (bgmBuf) {
      if (then) then();
      return;
    }
    if (then) bgmWaiters.push(then);
    if (bgmLoading) return;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      bgmWaiters.length = 0;
      return;
    }
    if (!actx) {
      try {
        actx = new Ctx();
      } catch (e) {
        bgmWaiters.length = 0;
        return;
      }
    }
    bgmLoading = true;
    fetch(DIR + 'night_bgm.mp3')
      .then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.arrayBuffer();
      })
      .then(function (buf) {
        return actx.decodeAudioData(buf);
      })
      .then(function (audio) {
        bgmBuf = audio;
        bgmLoading = false;
        var list = bgmWaiters.splice(0);
        for (var i = 0; i < list.length; i++) list[i]();
      })
      .catch(function (err) {
        bgmLoading = false;
        bgmWaiters.length = 0;
        if (window.console) console.warn('[audio] 夜间背景音加载失败：', err);
      });
  }

  function bgmStart() {
    if (bgmNode || !bgmBuf || !actx || !bgmShouldPlay()) return;
    var src = actx.createBufferSource();
    src.buffer = bgmBuf;
    src.loop = true;
    var gain = actx.createGain();
    gain.gain.value = 0;
    src.connect(gain);
    gain.connect(actx.destination);
    try {
      src.start(0);
    } catch (e) {
      try {
        gain.disconnect();
      } catch (e2) {}
      return;
    }
    bgmNode = src;
    bgmGain = gain;
    bgmApply(BGM_FADE);
    // 浏览器还没被点过时 AudioContext 是 suspended：这时候声音出不来，
    // 提示主机点一下页面（与法官语音被拦时共用同一个提示条）。
    if (actx.state === 'suspended') {
      if (!bgmHinted) {
        bgmHinted = true;
        hint('点一下页面开启夜间背景音');
      }
    } else {
      bgmHinted = false;
    }
  }

  function bgmStop(fade) {
    if (!bgmNode) return;
    var src = bgmNode;
    var gain = bgmGain;
    var d = fade || 0;
    bgmNode = null;
    bgmGain = null;
    if (gain && actx) {
      var g = gain.gain;
      var t = actx.currentTime;
      try {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
        g.linearRampToValueAtTime(0, t + d);
      } catch (e) {}
    }
    setTimeout(function () {
      try {
        src.stop();
      } catch (e) {}
      try {
        src.disconnect();
      } catch (e) {}
      if (gain) {
        try {
          gain.disconnect();
        } catch (e) {}
      }
    }, d * 1000 + 150);
  }

  // 要不要出声只在这里判断一次：进夜/天亮、开关背景音、切换发声窗口都走它。
  function bgmSync() {
    if (bgmShouldPlay()) {
      bgmLoad(bgmStart);
      return;
    }
    bgmDucked = false;
    bgmStop(BGM_FADE_OUT);
  }

  function bgmDuck(on) {
    if (bgmDucked === on) return;
    bgmDucked = on;
    bgmApply(on ? 0.35 : BGM_DUCK_UNDO);
  }

  // 页面被点一下/按一下键，就有资格出声了：顺手把被拦住的背景音接上。
  function bgmKick() {
    if (actx && actx.state === 'suspended') {
      var p = actx.resume();
      if (p && p.then) {
        p.then(function () {
          bgmHinted = false;
          var el = document.getElementById('audioHint');
          if (el && el.textContent.indexOf('背景音') >= 0) el.hidden = true;
        }).catch(function () {});
      }
    }
    if (bgmShouldPlay()) bgmStart();
  }

  document.addEventListener('pointerdown', bgmKick, true);
  document.addEventListener('keydown', bgmKick, true);

  // ---------- 快照 → 播报 ----------

  function roleOf(label) {
    var m = /等待(.+?)操作中/.exec(label || '');
    return m ? m[1].trim() : '';
  }

  // 天亮后报昨晚的死讯：优先按公开时间线里的 death 事件报座位，
  // 没死人则报平安夜。警长竞选会把死讯压到警徽落地，所以这里
  // 每收到一条快照都试一次，报过就记住夜数，避免重连/暂停后重播。
  function reportNight(s) {
    if (s.winner) return;
    var n = s.night || 0;
    if (!n || n <= dawnAnnounced || !s.timeline) return;
    var seats = [];
    var hadDeath = false;
    var peace = false;
    for (var i = 0; i < s.timeline.length; i++) {
      var e = s.timeline[i];
      if (!e || e.night !== n) continue;
      if (e.kind === 'death') {
        hadDeath = true;
        var list = e.seats || [];
        for (var j = 0; j < list.length; j++) {
          var seat = list[j];
          if (seat > 0 && seats.indexOf(seat) < 0) seats.push(seat);
        }
      } else if (e.kind === 'peace') {
        peace = true;
      }
    }
    if (!seats.length && !peace) {
      // 时间线里有死讯但没带座位：退回一句笼统的播报。
      if (hadDeath) {
        dawnAnnounced = n;
        cue('day_deaths');
      }
      return;
    }
    dawnAnnounced = n;
    if (!seats.length) {
      cue('day_peace');
      return;
    }
    seats.sort(function (a, b) { return a - b; });
    for (var k = 0; k < seats.length; k++) {
      cue('dead_' + seats[k], k ? 250 : 0);
    }
  }

  function onState(s) {
    if (!s || s.type !== 'state') return;
    if (!s.started) {
      prev = { stageKey: '', label: '', dayStage: '', speechSeat: 0, winner: '' };
      nightRole = '';
      nightAsk = '';
      nightActed = {};
      nightClosed = {};
      nightAutoPending = {};
      if (autoTimer) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
      dawnAnnounced = 0;
      bgmNight = false;
      bgmSync();
      return;
    }

    var st = s.stage || {};

    // 暂停只是把时间冻住，不是“离开夜晚”。这里直接忽略，
    // 也不更新 prev / 夜间状态，恢复后才不会把开场白再播一遍。
    // 不看 stage.key 也不看 paused 字段：服务端只要标了暂停，一律不发声。
    if (s.paused || st.key === 'pause') return;

    var isNight = st.key === 'night';

    // 主机刷新/重连时已经在白天：把当前这一夜当作“报过了”，
    // 不要一进页面就把上一夜的死讯补播一遍。
    if (!prev.stageKey && !isNight && s.night > 0) dawnAnnounced = s.night;

    // 整局结束。
    if (s.winner && s.winner !== prev.winner) {
      stopAll();
      bgmNight = false;
      bgmSync();
      cue('day_win');
    }

    // 夜里全程循环播背景音，天亮/结束时淡出。暂停不改变这个状态：
    // 暂停只是把时间冻住，人还在夜里。
    if (!s.winner && isNight !== bgmNight) {
      bgmNight = isNight;
      bgmSync();
    }

    // 夜里：先报「天黑请闭眼」，再按实际被叫到的人报开场或操作句。
    if (isNight) {
      if (prev.stageKey !== 'night') {
        cue('begin_night');
        nightRole = '';
        nightAsk = '';
        nightActed = {};
        nightClosed = {};
        nightAutoPending = {};
      }

      var ask = s.ask || null;
      if (ask && ask.seat && ask.skill) {
        var id = ask.seat + '|' + ask.skill;
        if (id !== nightAsk) {
          var name = roleOf(st.label);
          if (name) {
            if (!nightActed[ask.seat]) {
              // 今晚第一次叫到这个座位：先给上一个角色补闭眼，再报这个角色。
              // 这样在场角色也有一句闭眼，离场角色三秒后的闭眼才不突兀，
              // 桌上没法靠“怎么只有他有闭眼”反推出谁不在场。
              if (name !== nightRole && !nightClosed[name]) {
                if (nightRole) closeRole(nightRole);
                nightRole = name;
                if (ask.auto) {
                  cueAuto(name, 'begin_' + (ROLE_KEY[name] || 'wolf'), ask.seat, ask.skill);
                } else {
                  cue('begin_' + (ROLE_KEY[name] || 'wolf'));
                }
              }
              nightActed[ask.seat] = true;
            } else {
              // 同一个座位换了一手操作。只保留“狼队刀人”这一句公共提示：
              // 女巫毒药、邪恶商人交易、种狼感染、查验、追刀、学习这些第二手技能
              // 一旦单独播报，等于告诉全场“这个技能还在，或者刚刚用了”，所以静音。
              if (name === '狼人' && !nightClosed[name]) {
                nightRole = '狼人';
                cue('act_wolf');
              }
            }
            nightAsk = id;
          }
        }
      }
    } else if (prev.stageKey === 'night' && !s.winner && (s.day || (s.phase || '').indexOf('天') >= 0)) {
      // 天亮了：先收尾上一个角色，再报天亮。这里不能只看 s.day：
      // 刚公布死讯时主机还在结算（busy），s.day 可能还是 false。
      // 最后一个角色也要闭眼；前面已经在换人/自动闭眼时收过尾的，这里跳过。
      if (nightRole) closeRole(nightRole);
      nightRole = '';
      nightAsk = '';
      nightActed = {};
      nightClosed = {};
      nightAutoPending = {};
      cue('begin_night_end', 700);
    }

    // 天亮后的死讯/平安夜。警长竞选压后公布时，也会在后面的快照补上。
    if (!isNight) reportNight(s);

    // 白天阶段切换。
    var skipSeat = 0;
    if (s.dayStage && s.dayStage !== prev.dayStage) {
      var key = DAY_KEY[s.dayStage];
      if (key) cue(key);
      // 刚报过「开始发言」，这一棒的座位号就不再重复报。
      if (s.dayStage === 'speech' && s.speech) skipSeat = s.speech.seat || 0;
    }

    // 发言换人：播「N 号玩家」+「请发言」。
    var seat = s.speech && s.speech.seat ? s.speech.seat : 0;
    if (s.dayStage === 'speech' && seat && seat !== prev.speechSeat && seat !== skipSeat) {
      cue('seat_' + seat);
      cue('ph_speak', 100);
    }

    prev = {
      stageKey: st.key || '',
      label: st.label || '',
      dayStage: s.dayStage || '',
      speechSeat: seat,
      winner: s.winner || '',
    };
  }

  // ---------- 连接 ----------

  var ws = null;
  var retry = 0;

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    // 与主机页同一条通道（?host=1）；attach() 会立刻推 hello + 快照，不需要额外握手。
    var sock = new WebSocket(proto + location.host + '/ws?host=1');
    ws = sock;
    sock.onopen = function () {
      retry = 0;
    };
    sock.onmessage = function (ev) {
      var m;
      try {
        m = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      if (m.type === 'state') onState(m);
    };
    sock.onclose = function () {
      if (ws === sock) ws = null;
      setTimeout(connect, Math.min(8000, 400 * Math.pow(1.6, retry++)));
    };
    sock.onerror = function () {};
  }

  // ---------- 开关 ----------

  function hint(text) {
    var el = document.getElementById('audioHint');
    if (!el) return;
    if (text) el.textContent = text;
    el.hidden = false;
  }

  function paintBgm(btn) {
    btn.textContent = bgmOn ? '🎵 音乐开' : '🎵 音乐关';
    btn.setAttribute('aria-label', bgmOn ? '关闭夜间背景音' : '打开夜间背景音');
    if (bgmOn) btn.removeAttribute('data-off');
    else btn.setAttribute('data-off', '1');
  }

  function mount() {
    var dock = document.createElement('div');
    dock.id = 'audioDock';
    dock.className = 'audio-dock';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'audioToggle';
    btn.className = 'audio-toggle';
    btn.textContent = muted ? '🔇 语音关' : '🔊 语音开';
    btn.setAttribute('aria-label', muted ? '打开法官语音' : '关闭法官语音');
    btn.addEventListener('click', function () {
      muted = !muted;
      try {
        localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
      } catch (e) {}
      btn.textContent = muted ? '🔇 语音关' : '🔊 语音开';
      btn.setAttribute('aria-label', muted ? '打开法官语音' : '关闭法官语音');
      if (muted) stopAll();
    });
    dock.appendChild(btn);

    var gbtn = document.createElement('button');
    gbtn.type = 'button';
    gbtn.id = 'bgmToggle';
    gbtn.className = 'audio-toggle';
    paintBgm(gbtn);
    gbtn.addEventListener('click', function () {
      bgmOn = !bgmOn;
      try {
        localStorage.setItem(BGM_KEY, bgmOn ? '1' : '0');
      } catch (e) {}
      paintBgm(gbtn);
      bgmKick(); // 是用户点的，正好借此解锁自动播放
      bgmSync();
    });
    dock.appendChild(gbtn);

    document.body.appendChild(dock);

    var tip = document.createElement('div');
    tip.id = 'audioHint';
    tip.className = 'audio-hint';
    tip.hidden = true;
    tip.textContent = '点一下页面开启法官语音';
    tip.addEventListener('click', function () {
      tip.hidden = true;
      bgmKick();
      pump();
    });
    document.body.appendChild(tip);

    claimLeader();
    setInterval(claimLeader, 1500);
    window.addEventListener('storage', function (e) {
      if (e.key === LEADER_KEY) claimLeader();
    });
    window.addEventListener('pagehide', function () {
      var rec = readLeader();
      if (rec && rec.id === TAB_ID) {
        try {
          localStorage.removeItem(LEADER_KEY);
        } catch (e) {}
      }
    });

    // 先把背景音读进来解码好，第一夜就不用等 748KB 的下载。
    if (bgmOn) setTimeout(function () { bgmLoad(); }, 1500);

    if (window.WolfassignWeb) {
      ws = window.WolfassignWeb.hostSocket;
      window.WolfassignWeb.audioState = onState;
    } else {
      connect();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
