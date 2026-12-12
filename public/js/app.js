(function () {
  // Menu toggles (mobile header / admin sidebar)
  document.querySelectorAll('[data-toggle]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var el = document.querySelector(btn.getAttribute('data-toggle'));
      if (el) el.classList.toggle('open');
    });
  });

  // Confirmation before destructive actions
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) {
      if (f.dataset.skipConfirm) return;
      if (!confirm(f.getAttribute('data-confirm'))) e.preventDefault();
    });
  });

  // Copy buttons
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      navigator.clipboard && navigator.clipboard.writeText(b.getAttribute('data-copy'));
      b.textContent = '✓';
      setTimeout(function () { b.textContent = '📋'; }, 1200);
    });
  });

  // Quiz timer: auto-submit when time runs out
  var timer = document.getElementById('timer');
  var quizForm = document.getElementById('quizForm');
  if (timer && quizForm) {
    var left = parseInt(timer.dataset.seconds, 10);
    var span = timer.querySelector('span');
    var tick = function () {
      var m = Math.floor(left / 60), s = left % 60;
      span.textContent = (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
      if (left <= 60) timer.style.background = '#dc2626';
      if (left <= 0) {
        quizForm.dataset.skipConfirm = '1';
        quizForm.submit();
        return;
      }
      left--;
      setTimeout(tick, 1000);
    };
    tick();
  }
  if (quizForm) {
    var dirty = false;
    quizForm.addEventListener('change', function () { dirty = true; });
    window.addEventListener('beforeunload', function (e) { if (dirty && !quizForm.dataset.submitting) { e.preventDefault(); e.returnValue = ''; } });
    quizForm.addEventListener('submit', function () { quizForm.dataset.submitting = '1'; });
  }

  // Lesson form: show fields for the chosen lesson type
  var lessonForm = document.getElementById('lessonForm');
  if (lessonForm) {
    var update = function () {
      var checked = lessonForm.querySelector('input[name=type]:checked');
      var type = checked ? checked.value : 'video';
      lessonForm.querySelectorAll('[data-show]').forEach(function (el) {
        el.style.display = el.getAttribute('data-show').split(' ').indexOf(type) >= 0 ? '' : 'none';
      });
    };
    lessonForm.querySelectorAll('input[name=type]').forEach(function (r) { r.addEventListener('change', update); });
    update();
  }

  // Quiz editor: add an option row
  document.querySelectorAll('[data-add-option]').forEach(function (b) {
    b.addEventListener('click', function () {
      var box = b.previousElementSibling;
      var n = box.querySelectorAll('.opt-row').length;
      var row = document.createElement('div');
      row.className = 'opt-row';
      row.innerHTML = '<input type="radio" name="correct" value="' + n + '"><input type="text" name="options" placeholder="الخيار ' + (n + 1) + '">';
      box.appendChild(row);
    });
  });
})();
