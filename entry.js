(() => {
  const $ = id => document.getElementById(id);
  function join(raw, fromLink) {
    const code = raw.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) {
      $('message').textContent = '请核对 8 位房间号，不含字母 I、O 和数字 0、1。';
      $('room').setAttribute('aria-invalid', 'true');
      $('room').focus();
      return;
    }
    const link = './player.html?room=' + code;
    if (fromLink) location.replace(link);
    else location.assign(link);
  }
  const code = new URLSearchParams(location.search).get('room');
  if (code) join(code, true);
  $('help').onclick = () => $('instructions').showModal();
  $('join').onsubmit = e => { e.preventDefault(); join($('room').value, false); };
  $('room').oninput = () => {
    $('message').textContent = '';
    $('room').removeAttribute('aria-invalid');
  };
})();
