/* Beispielkurs (SCORM 1.2 und 2004) für Kraken – zeigt Wiedereinstieg, Punkte und Status */
(function () {
  var want = /[?&]v=2004/.test(location.search) ? '2004' : '1.2';
  function find(win) {
    for (var i = 0; i < 10 && win; i++) {
      try {
        if (want === '2004' && win.API_1484_11) return win.API_1484_11;
        if (want === '1.2' && win.API) return win.API;
      } catch (e) { /* fremder Rahmen */ }
      if (win === win.parent) break;
      try { win = win.parent; } catch (e) { break; }
    }
    return null;
  }
  var api = find(window);
  var v12 = want === '1.2';
  function call(a, b) { if (!api) return ''; return v12 ? api['LMS' + a](b === undefined ? '' : b) : api[a](b === undefined ? '' : b); }
  function get(k) { return api ? (v12 ? api.LMSGetValue(k) : api.GetValue(k)) : ''; }
  function set(k, val) { if (api) v12 ? api.LMSSetValue(k, String(val)) : api.SetValue(k, String(val)); }
  var K = v12
    ? { loc: 'cmi.core.lesson_location', status: 'cmi.core.lesson_status', raw: 'cmi.core.score.raw', min: 'cmi.core.score.min', max: 'cmi.core.score.max', exit: 'cmi.core.exit', name: 'cmi.core.student_name' }
    : { loc: 'cmi.location', raw: 'cmi.score.raw', min: 'cmi.score.min', max: 'cmi.score.max', exit: 'cmi.exit', name: 'cmi.learner_name' };

  var pages = document.querySelectorAll('.page');
  var at = 0;
  call('Initialize');
  var name = get(K.name);
  var resume = parseInt(get(K.loc), 10);
  if (!isNaN(resume) && resume > 0 && resume < pages.length) at = resume;
  if (v12) { if (!get(K.status) || get(K.status) === 'not attempted') set(K.status, 'incomplete'); }
  else if (get('cmi.completion_status') !== 'completed') set('cmi.completion_status', 'incomplete');

  function show() {
    for (var i = 0; i < pages.length; i++) pages[i].className = 'page' + (i === at ? ' on' : '');
    document.getElementById('step').textContent = 'Seite ' + (at + 1) + ' von ' + pages.length + (name ? ' · ' + name : '');
    document.getElementById('back').className = at === 0 ? 'hidden' : '';
    document.getElementById('next').className = at === pages.length - 1 ? 'hidden' : '';
    document.getElementById('check').className = at === pages.length - 1 ? '' : 'hidden';
    set(K.loc, at);
    set(K.exit, 'suspend');
    call('Commit');
  }
  document.getElementById('back').onclick = function () { at--; show(); };
  document.getElementById('next').onclick = function () { at++; show(); };
  document.getElementById('check').onclick = function () {
    var f = document.getElementById('quiz');
    var right = (f.q1.value === 'b') + (f.q2.value === 'a') + (f.q3.value === 'b');
    var pct = Math.round((right / 3) * 100);
    var ok = pct >= 70;
    set(K.min, 0); set(K.max, 100); set(K.raw, pct);
    if (v12) set(K.status, ok ? 'passed' : 'failed');
    else { set('cmi.score.scaled', (pct / 100).toFixed(2)); set('cmi.completion_status', 'completed'); set('cmi.success_status', ok ? 'passed' : 'failed'); }
    set(K.exit, ok ? '' : 'suspend');
    call('Commit');
    var r = document.getElementById('result');
    r.textContent = ok ? 'Bestanden mit ' + pct + ' %. Sie können den Kurs jetzt beenden.' : pct + ' % – nötig sind 70 %. Bitte noch einmal.';
    r.className = ok ? 'ok' : 'bad';
  };
  document.getElementById('finish').onclick = function () { call(v12 ? 'Finish' : 'Terminate'); document.querySelector('main').innerHTML = '<h1>Danke!</h1><p>Sie können dieses Fenster schließen.</p>'; };
  window.addEventListener('pagehide', function () { call('Commit'); });
  show();
})();
