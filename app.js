/* 汉字 каждый час — приложение работает полностью на телефоне.
 * Слова и прогресс хранятся в IndexedDB (в телефоне), поэтому доступны офлайн.
 */
(function () {
  'use strict';

  const SRS = window.SRS;
  const DB_NAME = 'hz-hourly';
  const DB_VERSION = 1;
  const DEFAULT_SETTINGS = {
    intervalMin: 60,      // перерыв между напоминаниями
    pinyinMode: 'both',   // both | panel | choice — как проверять пиньинь
    trainingMode: 'mix',  // какой вид вопросов задавать
    sessionSize: 15,      // карточек (вопросов) за тренировку
    nextAt: 0,            // когда напомнить в следующий раз
    installedAt: 0,
    lastNotifiedAt: 0,
  };

  // =================== IndexedDB ===================
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('cards')) d.createObjectStore('cards', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  function tx(store, mode, fn) {
    return db().then((d) => new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      let out;
      try { out = fn(t.objectStore(store)); } catch (e) { reject(e); return; }
      const value = out && out.result !== undefined ? out.result : out;
      let settled = false;
      const settle = () => { if (!settled) { settled = true; resolve(value); } };
      t.oncomplete = settle;
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
      // в некоторых окружениях транзакция завершается раньше установки oncomplete
      if (t._completed) settle();
    }));
  }

  const all = (store) => tx(store, 'readonly', (s) => s.getAll());
  const put = (store, value) => tx(store, 'readwrite', (s) => s.put(value));
  const del = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));

  // =================== состояние ===================
  let cards = [];
  let settings = { ...DEFAULT_SETTINGS };
  let session = { queue: [], index: 0, done: 0, correct: 0 };
  let parsed = { rows: [], bad: [] };
  let pendingPhoto = null;

  // =================== утилиты ===================
  // надёжный поиск: querySelector, а если он не сработал — по id
  const $ = (sel) => document.querySelector(sel) ||
    (sel.charAt(0) === '#' ? document.getElementById(sel.slice(1)) : null);
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `c_${Date.now()}_${Math.random().toString(16).slice(2)}`);

  let toastTimer = null;
  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2500);
  }

  function photoUrl(photo) {
    if (!photo) return '';
    if (typeof photo === 'string') return photo;
    if (!photo.__url) photo.__url = URL.createObjectURL(photo);
    return photo.__url;
  }

  function releaseUrls() {
    cards.forEach((c) => {
      if (c.photo && typeof c.photo !== 'string' && c.photo.__url) {
        URL.revokeObjectURL(c.photo.__url);
        delete c.photo.__url;
      }
    });
  }

  /** Уменьшает фото, чтобы телефон не переполнялся. */
  function shrinkImage(file, maxSide = 1400, quality = 0.8) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        canvas.toBlob((blob) => resolve(blob || file), 'image/jpeg', quality);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  // =================== загрузка данных ===================
  async function loadAll() {
    const stored = await storeAll('settings');
    const map = {};
    stored.forEach((s) => { map[s.key] = s.value; });
    settings = { ...DEFAULT_SETTINGS, ...map };
    if (!settings.seededAt) await seed();
    cards = (await storeAll('cards')).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    // подстраховка: если стартовые слова почему-то не легли — грузим встроенный список
    if (!cards.length && Array.isArray(window.SEED_WORDS) && window.SEED_WORDS.length) {
      const now = Date.now();
      for (let i = 0; i < window.SEED_WORDS.length; i += 1) {
        await addCard({ ...window.SEED_WORDS[i], createdAt: now + i });
      }
      cards = (await storeAll('cards')).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }
  }

  async function seed() {
    try {
      const res = await fetch('seed.json', { cache: 'no-store' });
      if (!res.ok) return;
      const list = await res.json();
      const now = Date.now();
      for (let i = 0; i < list.length; i += 1) {
        const w = list[i];
        // слова приходят постепенно: по три сразу, дальше каждые 30 минут
        const due = now + Math.floor(i / 3) * 30 * 60 * 1000;
        await storePut('cards', {
          id: uid(), ...w, stage: 0, due, correct: 0, wrong: 0, archived: 0, createdAt: now + i,
        });
      }
      await saveSetting('seededAt', now);
    } catch (e) {
      console.warn('seed failed', e);
    }
  }

  async function saveSetting(key, value) {
    settings[key] = value;
    await storePut('settings', { key, value });
  }

  // =================== режим «без базы» ===================
  // Если IndexedDB недоступна (приватный режим, старая версия Chrome),
  // приложение всё равно работает — карточки живут в памяти этой вкладки.
  let memoryOnly = false;
  let memoryStore = { cards: new Map(), settings: new Map() };
  let seededV = false;

  /** Совместимая обёртка хранилища: IndexedDB или память. */
  async function storeAll(name) {
    if (memoryOnly) return [...memoryStore[name].values()].map((v) => ({ ...v }));
    try {
      return await all(name);
    } catch (e) {
      console.warn('fallback to memory', e);
      memoryOnly = true;
      markMemory();
      return storeAll(name);
    }
  }

  async function storePut(name, value) {
    if (memoryOnly) {
      const k = name === 'settings' ? value.key : value.id;
      memoryStore[name].set(k, { ...value });
      return;
    }
    try {
      await put(name, value);
    } catch (e) {
      console.warn('fallback to memory', e);
      memoryOnly = true;
      markMemory();
      memoryStore[name].set(name === 'settings' ? value.key : value.id, { ...value });
    }
  }

  async function storeDel(name, key) {
    if (memoryOnly) { memoryStore[name].delete(key); return; }
    try { await del(name, key); } catch (e) { memoryOnly = true; memoryStore[name].delete(key); }
  }

  function markMemory() {
    const el = $('#homeSub');
    if (el && !memoryOnlyShown) {
      memoryOnlyShown = true;
      el.textContent = (el.textContent || '') + ' · режим без сохранения (приватный режим браузера)';
    }
  }
  let memoryOnlyShown = false;

  // =================== экраны ===================
  const VIEWS = ['home', 'session', 'done', 'add', 'list', 'photo', 'settings'];

  /** Экраны открываем вручную: ошибка classList в старом движке
   *  раньше валила весь запуск приложения. */
  function go(name) {
    VIEWS.forEach((v) => {
      const el = document.getElementById(`view-${v}`);
      if (el) el.hidden = v !== name;
    });
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.go === name || (name === 'home' && t.dataset.go === 'home');
      t.classList.toggle('active', on);
    });
    if (name === 'home') renderHome();
    if (name === 'settings') renderSettings();
    window.scrollTo(0, 0);
  }

  function renderHome() {
    const now = Date.now();
    const live = cards.filter((c) => !c.archived);
    const due = SRS.dueCount(live, now);
    $('#homeSub').textContent = live.length === 0
      ? 'Добавь первое слово — и начнём.'
      : due > 0
        ? `Готовы к повторению: ${due} · всего слов: ${live.length}`
        : `Все повторены. Следующее — ${SRS.describeDue(Math.min(...live.map((c) => c.due || 0)), now)}`;
    // подпись кнопки не меняем: иначе её «съедают» некоторые пути (иначе кнопка выглядит мёртвой)
    $('#btnStart').textContent = 'Начать тренировку';
    $('#wordCount').textContent = live.length ? `(${live.length})` : '';

    const pill = $('#duePill');
    pill.hidden = !(due > 0);
    if (due > 0) pill.textContent = `${due} на повторение`;

    const list = $('#wordList');
    list.innerHTML = '';
    if (!live.length) {
      list.innerHTML = '<li class="empty" style="cursor:default">Пока пусто. Нажми «＋ Добавить».</li>';
      return;
    }
    live.slice().reverse().forEach((c) => {
      const li = document.createElement('li');
      const url = photoUrl(c.photo);
      li.innerHTML = `
        ${url ? `<img class="thumb" src="${url}" alt="">` : ''}
        <span class="ch"></span>
        <span class="meta"><div class="py"></div><div class="ru"></div></span>
        <span class="when"></span>`;
      li.querySelector('.ch').textContent = c.hanzi;
      li.querySelector('.py').textContent = c.pinyin || '';
      li.querySelector('.ru').textContent = c.meaning || '';
      li.querySelector('.when').textContent = SRS.isDue(c, now) ? 'сейчас' : SRS.describeDue(c.due, now);
      // касание по слову в списке ничего не открывает: кнопка тренировки — сверху
      list.appendChild(li);
    });
  }

  // =================== тренировка: пишу от руки, программа проверяет ===================
  let pad = null;        // { canvas, ctx, strokes, drawing }
  let currentQuestion = null;
  let currentResult = null;
  let choiceOptions = null;
  // история для «Отмена»: что было до последнего действия (черта/ввод пиньиня)
  let lastAction = null;
  let answeredCurrent = false;

  const PAD_SIZE = 600;  // внутреннее разрешение холста

  function initPad() {
    if (pad) return pad;
    const canvas = document.getElementById('pad');
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    pad = { canvas, ctx, strokes: [], drawing: false };
    const toLocal = (ev) => {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      return { x: (ev.clientX - rect.left) * scaleX, y: (ev.clientY - rect.top) * scaleY };
    };
    const start = (ev) => {
      if (answeredCurrent) return;
      ev.preventDefault();
      lastAction = { type: 'pad', strokes: (pad.strokes || []).map((s) => s.slice()) };
      pad.drawing = true;
      pad.strokes.push([toLocal(ev)]);
      drawPad();
    };
    const move = (ev) => {
      if (!pad.drawing) return;
      ev.preventDefault();
      const stroke = pad.strokes[pad.strokes.length - 1];
      const p = toLocal(ev);
      const last = stroke[stroke.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) < 2) return;
      stroke.push(p);
      drawPad();
    };
    const end = (ev) => {
      if (!pad.drawing) return;
      if (ev.preventDefault) ev.preventDefault();
      pad.drawing = false;
    };
    if (window.PointerEvent) {
      canvas.addEventListener('pointerdown', (ev) => { if (canvas.setPointerCapture) { try { canvas.setPointerCapture(ev.pointerId); } catch (err) { /* ignore */ } } start(ev); });
      canvas.addEventListener('pointermove', move);
      canvas.addEventListener('pointerup', end);
      canvas.addEventListener('pointercancel', end);
    } else {
      canvas.addEventListener('touchstart', (ev) => start(ev.touches[0]), { passive: false });
      canvas.addEventListener('touchmove', (ev) => move(ev.touches[0]), { passive: false });
      canvas.addEventListener('touchend', end);
      canvas.addEventListener('mousedown', start);
      canvas.addEventListener('mousemove', move);
      canvas.addEventListener('mouseup', end);
    }
    drawPad();
    return pad;
  }

  /** Маркер: на светлой доске — тёмный, на тёмной — белый (иначе не видно). */
  function inkColor() {
    try {
      const dark = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
        || (document.body && document.body.classList.contains('dark'));
      return dark ? '#ffffff' : '#1f2d3a';
    } catch (e) {
      return '#1f2d3a';
    }
  }

  function drawPad() {
    if (!pad) return;
    const { ctx } = pad;
    const w = pad.canvas.width;
    const h = pad.canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = inkColor();
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    pad.strokes.forEach((stroke) => {
      if (!stroke.length) return;
      ctx.beginPath();
      ctx.moveTo(stroke[0].x, stroke[0].y);
      for (let i = 1; i < stroke.length; i += 1) ctx.lineTo(stroke[i].x, stroke[i].y);
      if (stroke.length === 1) ctx.lineTo(stroke[0].x + 1, stroke[0].y + 1);
      ctx.stroke();
    });
  }

  function erasePad() {
    // на вопросе с пиньинем «Стереть» очищает поле ввода
    if (currentQuestion && (currentQuestion.kind === 'pinyin' || currentQuestion.kind === 'pinyin_panel')) {
      lastAction = { type: 'text', value: getPinyinInput() };
      const inputEl = $('#pinyinInput');
      if (inputEl) inputEl.value = '';
      return;
    }
    if (!pad) return;
    pad.strokes = [];
    drawPad();
    hideHintLayer();
  }

  function padBox() {
    // данные черт в шкале 0..1000 → площадь холста с отступом 8%
    const margin = PAD_SIZE * 0.08;
    return { x: margin, y: margin, size: PAD_SIZE - margin * 2 };
  }

  /** Черты всего слова: для «我们» — черты «我», затем черты «们» со сдвигом. */
  function mediansFor(card) {
    const table = window.STROKES;
    if (!table || !card) return null;
    if (table[card.hanzi]) return table[card.hanzi].medians;
    const chars = Array.from(card.hanzi || '').filter((ch) => table[ch]);
    if (!chars.length) return null;
    const yRange = (ms) => {
      const ys = ms.flat().map(([, y]) => y);
      return { min: Math.min(...ys), max: Math.max(...ys) };
    };
    // одиночный иероглиф заполняет квадрат целиком; в слове делим ширину поровну
    const cell = 1000 / chars.length;
    const out = [];
    chars.forEach((ch, index) => {
      const ms = table[ch].medians;
      const { min, max } = yRange(ms);
      const span = Math.max(1, max - min);
      const scale = 1000 / span;
      const dx = index * cell + cell * 0.06;
      ms.forEach((stroke) => {
        out.push(stroke.map(([x, y]) => [dx + (x / 1000) * cell * 0.88, (y - min) * scale]));
      });
    });
    return out;
  }

  function strokesForMedians(medians) {
    const box = padBox();
    const k = box.size / 1000;
    return medians.map((stroke) => stroke.map(([x, y]) => ({ x: box.x + x * k, y: box.y + y * k })));
  }

  /** Задание на текущий вопрос. */
  function buildQuestion(card, prevType) {
    let type = SRS.pickQuestionType(card, Math.random, prevType, SRS.typesForMode(settings.trainingMode));
    // если выбран тип «по иероглифу → пиньинь», заменяем его на выбранный режим
    if (type === 'hanzi_to_pinyin') type = SRS.pinyinTypeFor(settings.pinyinMode, Math.random);
    const q = SRS.questionFor(card, type);
    return { id: card.id, type, prompt: q.prompt, ask: q.ask, kind: q.kind };
  }

  // Кнопка «Начать тренировку» должна работать всегда: если сюда попали —
  // значит код загрузился, и тренировка обязана открыться.
  function startSession() {
    if (!cards.filter((c) => !c.archived).length) { go('add'); return; }
    const size = SRS.sessionSize(cards, settings.sessionSize);
    const queue = SRS.pickSession(cards, size, Date.now(), (c) => !c.archived);
    const items = [];
    let prevType = null;
    queue.forEach((c, i) => {
      const q = buildQuestion(cards.find((x) => x.id === c.id) || c, prevType);
      prevType = q.type;
      items.push(q);
    });
    session = { queue: items, index: 0, done: 0, correct: 0 };
    go('session');
    renderSessionCard();
  }

  function cardById(id) { return cards.find((c) => c.id === id); }

  function renderSessionCard() {
    const q = session.queue[session.index];
    if (!q) { finishSession(); return; }
    const card = cardById(q.id);
    if (!card) { session.index += 1; renderSessionCard(); return; }

    currentQuestion = q;
    currentResult = null;
    answeredCurrent = false;
    const typeInfo = SRS.QUESTION_TYPES.find((t) => t.id === q.type) || {};
    $('#modePill').textContent = typeInfo.label || '';
    $('#sessionProgress').textContent = `вопрос ${session.index + 1} из ${session.queue.length}`;
    $('#faceHint').textContent = q.ask;
    $('#faceHanzi').textContent = q.prompt;
    $('#faceHanzi').style.fontSize = q.kind === 'pinyin' ? '2.2rem' : '';

    erasePad();
    $('#verdict').hidden = true;
    $('#verdict').className = 'verdict';
    $('#verdict').textContent = '';
    $('#answer').hidden = true;
    $('#answerActions').hidden = true;
    hideCompare();
    $('#btnCheck').hidden = false;
    $('#btnErase').hidden = false;
    $('#btnHint').hidden = false;
    $('#btnCheck').textContent = 'Проверить';

    // для вопроса на пиньинь: поле ввода (+ панель тонов) или 4 варианта — вместо холста
    const isPinyin = q.kind === 'pinyin' || q.kind === 'pinyin_panel';
    const isChoice = q.kind === 'pinyin_choice' || q.kind === 'hanzi_choice';
    const box = $('#pinyinBox');
    const input = $('#pinyinInput');
    const area = document.querySelector('.write-area');
    const tonePanel = $('#tonePanel');
    const choiceList = $('#choiceList');
    if (box) box.hidden = !isPinyin;
    if (area) area.hidden = isPinyin || isChoice;
    if (tonePanel) {
      tonePanel.hidden = q.kind !== 'pinyin_panel';
      if (q.kind === 'pinyin_panel') buildTonePanel();
    }
    if (choiceList) {
      choiceList.hidden = !isChoice;
      if (isChoice) buildChoices();
    }
    if (input) {
      input.value = '';
      if (isPinyin) setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 150);
    }
    if ($('#padHint')) {
      $('#padHint').textContent = isPinyin || isChoice ? '' : 'напиши иероглиф пальцем';
    }
    // кнопка проверки не нужна там, где ответ выбирается касанием
    if (isChoice) {
      $('#btnCheck').hidden = true;
      $('#btnErase').hidden = true;
    }

    initPad();
  }

  /* ================= панель тонов ================= */

  /** Три строки кнопок: a, e, i / o, u, ü. */
  function buildTonePanel() {
    const rows = [
      ['a', 'e', 'i'],
      ['o', 'u', 'ü'],
    ];
    const container = $('#tonePanel');
    if (!container) return;
    container.innerHTML = '';
    rows.forEach((group) => {
      const row = document.createElement('div');
      row.className = 'tone-row';
      group.forEach((vowel) => {
        for (let tone = 1; tone <= 4; tone += 1) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'tone-btn';
          btn.dataset.base = vowel;
          btn.dataset.tone = String(tone);
          btn.textContent = PinyinCheck.accented(vowel, tone);
          row.appendChild(btn);
        }
      });
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'tone-btn tone-back';
      back.id = 'btnBackspace';
      back.textContent = '⌫';
      row.appendChild(back);
      container.appendChild(row);
    });
  }

  /** Нажатие на «ā» ставит тон 1 на гласную a в поле, и т. д. */
  function applyTone(vowel, tone) {
    const input = $('#pinyinInput');
    if (!input) return;
    const current = String(input.value || '');
    if (!current.trim()) {
      showVerdict(false, '✍️ Сначала напиши буквы, потом нажми тон');
      return;
    }
    lastAction = { type: 'text', value: current };
    // тон ставится на нужную гласную в последнем слоге
    input.value = PinyinCheck.placeTone(current, tone);
  }

  /** Стёрка: убирает последний символ. */
  function backspacePinyin() {
    const input = $('#pinyinInput');
    if (!input) return;
    lastAction = { type: 'text', value: String(input.value || '') };
    input.value = String(input.value || '').slice(0, -1);
  }

  /* ================= отмена последнего действия ================= */

  /**
   * Возвращает то, что было до последнего действия:
   * убирает последнюю нарисованную черту или откатывает последнюю букву/тон.
   */
  function undoLast() {
    if (answeredCurrent) return;
    if (!lastAction) {
      // истории нет — тогда просто убираем последнюю черту, если она есть
      if (pad && pad.strokes.length) {
        lastAction = { type: 'pad', strokes: pad.strokes.map((s) => s.slice()) };
      } else {
        showVerdict(false, '↶ Нечего отменять');
        return;
      }
    }
    if (lastAction.type === 'pad') {
      // откат холста: убираем последнюю черту
      if (pad) {
        pad.strokes = lastAction.strokes.length ? lastAction.strokes.slice(0, -1) : [];
        drawPad();
      }
    } else if (lastAction.type === 'text') {
      const input = $('#pinyinInput');
      if (input) input.value = lastAction.value;
    }
    lastAction = null;
    // прячем старый вердикт, чтобы экран был чистым
    const v = $('#verdict');
    if (v) { v.hidden = true; v.textContent = ''; }
  }

  /* ================= выбор из 4 вариантов ================= */

  /**
   * Варианты из РАЗНЫХ слов:
   *  - иероглифы: 你 / 好 / 我 / 吗
   *  - или пиньини разных слов: nǐ / hǎo / wǒ / ma
   */
  function wordOptions(card, useHanzi) {
    const pool = cards.filter((c) => {
      if (!c || c.archived || c.hanzi === card.hanzi) return false;
      if (!useHanzi && !c.pinyin) return false;
      return true;
    });
    const value = (c) => (useHanzi ? c.hanzi : c.pinyin);
    // перемешиваем и берём три других слова (значения не повторяются)
    const picked = [];
    SRS.shuffle(pool).forEach((c) => {
      if (picked.length >= 3) return;
      const v = value(c);
      if (picked.some((p) => value(p) === v)) return;
      picked.push(c);
    });
    const right = value(card);
    const options = [right, ...picked.map(value)];
    return { right, options: SRS.shuffle(options) };
  }

  /** Совсем похожие варианты (один слог, другие тоны) — только для «только выбор тона». */
  function sameLettersOptions(card) {
    const built = PinyinCheck.toneOptions(card.pinyin);
    // оставляем варианты с теми же буквами (только тон другой), добиваем до 4
    const same = built.options.filter((o) => PinyinCheck.stripTones(o) === PinyinCheck.stripTones(card.pinyin));
    const list = [card.pinyin, ...same.filter((o) => o !== card.pinyin)];
    return { right: card.pinyin, options: SRS.shuffle(list.slice(0, 4)) };
  }

  function buildChoices() {
    const list = $('#choiceList');
    const q = currentQuestion;
    const card = q && cardById(q.id);
    if (!list || !card) return;

    let built;
    if (q.kind === 'hanzi_choice') {
      // показываем пиньинь или перевод → выбираем ИЕРОГЛИФЫ разных слов
      built = wordOptions(card, true);
    } else if (q.type === 'pinyin_choice' || q.type === 'hanzi_choice_pinyin' || settings.pinyinMode === 'choice') {
      // «выбери пиньинь»: варианты — пиньини РАЗНЫХ слов
      built = wordOptions(card, false);
    } else {
      // строгий режим «только тон» — варианты одного слова с разными тонами
      built = sameLettersOptions(card);
    }
    choiceOptions = { right: built.right, options: built.options };
    list.innerHTML = '';
    list.classList.toggle('hanzi-grid', q.kind === 'hanzi_choice');
    built.options.forEach((option) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = q.kind === 'hanzi_choice' ? 'choice-btn choice-hanzi' : 'choice-btn';
      btn.dataset.value = option;
      btn.textContent = option;
      list.appendChild(btn);
    });
  }

  /** Ответ на вопрос с 4 вариантами: проверяем касанием, без кнопки «Проверить». */
  function chooseOption(value) {
    const q = currentQuestion;
    if (!q || answeredCurrent || !choiceOptions) return;
    const card = cardById(q.id);
    if (!card) return;
    const ok = value === choiceOptions.right;
    answeredCurrent = true;

    // подсветка выбранного и правильного
    const list = $('#choiceList');
    if (list) {
      Array.from(list.querySelectorAll('.choice-btn')).forEach((btn) => {
        if (btn.dataset.value === value) btn.classList.add(ok ? 'choice-ok' : 'choice-bad');
        if (!ok && btn.dataset.value === choiceOptions.right) btn.classList.add('choice-ok');
      });
    }

    const result = { result: ok ? 'correct' : 'wrong', expected: choiceOptions.right };
    showVerdict(ok, ok ? '✅ Правильно' : '❌ Неверно');
    showCompare(card, q);
    showAnswerDetails(card, result);
    countAnswer(card, ok);
    storePut('cards', cards.find((c) => c.id === card.id)).catch((e) => console.warn('не сохранилось', e));
  }

  /** Что введено в поле пиньиня. */
  function getPinyinInput() {
    const input = $('#pinyinInput');
    return input ? String(input.value || '').trim() : '';
  }

  /** Проверка ответа — без звука, только текст на экране. */
  function checkAnswer() {
    const q = currentQuestion;
    if (!q || answeredCurrent) return;
    const card = cardById(q.id);
    if (!card) return;
    const strokes = pad ? pad.strokes : [];
    let verdict;
    let result;

    if (q.kind === 'pinyin' || q.kind === 'pinyin_panel') {
      // пиньинь нельзя распознать пальцем — вводится в поле прямо на экране
      // (без system-окна: на телефоне оно часто закрывается и ответ теряется)
      const typed = getPinyinInput();
      if (!typed) {
        showVerdict(false, '✍️ Напиши пиньинь в поле на экране, потом нажми «Проверить»');
        return;
      }
      result = PinyinCheck.compare(typed, card.pinyin);
      verdict = PinyinCheck.verdict(result);
    } else {
      const medians = mediansFor(card);
      if (!medians) {
        // нет данных черт — считаем верным по факту «написал и проверил»
        result = { result: strokes.length ? 'correct' : 'empty', expected: card.hanzi };
        verdict = { ok: strokes.length > 0, text: strokes.length ? '✅ Правильно' : 'Сначала нарисуй иероглиф' };
      } else {
        result = HanziCheck.compare(strokes, padBox(), medians);
        verdict = HanziCheck.verdict(result);
      }
    }

    if (!verdict.ok && verdict.text.indexOf('Сначала') === 0) {
      showVerdict(verdict.ok, verdict.text);
      return;
    }

    currentResult = { q, card, result, verdict };
    answeredCurrent = true;
    showVerdict(verdict.ok, verdict.text);
    // главное: рядом с моим рисунком показать правильно напечатанный иероглиф
    showCompare(card, q);
    showAnswerDetails(card, result);
    // считаем ответ сразу, на диск пишем в фоне
    countAnswer(card, verdict.ok);
    storePut('cards', cards.find((c) => c.id === card.id)).catch((e) => console.warn('не сохранилось', e));
  }

  /**
   * Сравнение: слева мой рисунок (если писал), справа правильно напечатанный иероглиф.
   * Если пиньинь неверный — справа ещё и правильный пиньинь.
   */
  function showCompare(card, q) {
    const refCol = $('#boardRef');
    const ref = $('#compareRef');
    const mineLabel = $('#mineLabel');
    if (!refCol || !ref) return;

    // «как надо» становится справа от холста — ничего не надо листать
    ref.innerHTML = '';
    ref.appendChild(makeAnswerText(card, q));
    refCol.hidden = false;
    if (mineLabel) mineLabel.hidden = false;
  }

  /** Убирает вторую колонку: холст снова на всю ширину. */
  function hideCompare() {
    const refCol = $('#boardRef');
    const mineLabel = $('#mineLabel');
    if (refCol) refCol.hidden = true;
    if (mineLabel) mineLabel.hidden = true;
  }

  /** Печатает правильный ответ: иероглиф крупно и пиньинь под ним. */
  function makeAnswerText(card, q) {
    const wrap = document.createElement('div');
    wrap.className = 'compare-answer';
    const hanzi = document.createElement('div');
    hanzi.className = 'compare-hanzi';
    hanzi.textContent = card.hanzi;
    const pinyin = document.createElement('div');
    pinyin.className = 'compare-pinyin';
    pinyin.textContent = card.pinyin || '';
    // для вопроса «напиши пиньинь» главное — сам пиньинь
    if (q && q.kind === 'pinyin') pinyin.style.fontWeight = '700';
    wrap.appendChild(hanzi);
    wrap.appendChild(pinyin);
    const meaning = document.createElement('div');
    meaning.className = 'compare-meaning';
    meaning.textContent = card.meaning || '';
    wrap.appendChild(meaning);
    return wrap;
  }

  /** Копирует твой рисунок на маленький холст сравнения. */
  function copyPadTo(target) {
    if (!pad) return;
    const ctx = target.getContext('2d');
    ctx.clearRect(0, 0, target.width, target.height);
    const scale = target.width / pad.canvas.width;
    ctx.scale(scale, scale);
    ctx.drawImage(pad.canvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  function showVerdict(ok, text) {
    const box = $('#verdict');
    box.hidden = false;
    box.className = 'verdict ' + (ok ? 'ok' : 'bad');
    box.textContent = text;
  }

  function showAnswerDetails(card, result) {
    // иероглиф, пиньинь и перевод уже показаны в колонке «как надо» — здесь только пример и заметка
    const expected = result && result.expected && result.result !== 'correct'
      ? `Правильно: ${result.expected}`
      : '';
    $('#ansExample').textContent = [expected, card.example_zh, card.example_ru].filter(Boolean).join(' · ');
    $('#ansNote').textContent = card.note || '';
    $('#answer').hidden = false;
    $('#btnCheck').hidden = true;
    $('#btnHint').hidden = true;
    $('#btnErase').hidden = true;
    $('#answerActions').hidden = false;
    $('#btnNext').textContent = session.index + 1 >= session.queue.length ? 'Итог →' : 'Дальше →';
  }

  /** Считает ответ (ступень, срок, статистика по типу) — синхронно. */
  function countAnswer(card, ok) {
    const now = Date.now();
    const r = SRS.next(card.stage, ok, now);
    const qStats = { ...(card.q || {}) };
    const prev = qStats[currentQuestion.type] || { right: 0, wrong: 0 };
    qStats[currentQuestion.type] = { right: prev.right + (ok ? 1 : 0), wrong: prev.wrong + (ok ? 0 : 1) };
    const updated = {
      ...card,
      stage: r.stage,
      due: r.due,
      correct: (card.correct || 0) + (ok ? 1 : 0),
      wrong: (card.wrong || 0) + (ok ? 0 : 1),
      lastSeen: now,
      q: qStats,
    };
    const i = cards.findIndex((c) => c.id === card.id);
    if (i >= 0) cards[i] = updated; else cards.push(updated);
    session.done += 1;
    if (ok) session.correct += 1;
    return updated;
  }

  async function saveAnswer(card, ok) {
    const updated = countAnswer(card, ok);
    try {
      await storePut('cards', updated);
    } catch (e) {
      console.warn('не сохранилось', e);
    }
    return updated;
  }

  function nextQuestion() {
    if (!session.queue.length) { finishSession(); return; }
    // последний вопрос — итог тренировки и расписание следующей
    if (session.index + 1 >= session.queue.length) {
      scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
      session.index += 1;
      finishSession();
      return;
    }
    session.index += 1;
    renderSessionCard();
  }

  function showHint() {
    const q = currentQuestion;
    const card = q && cardById(q.id);
    if (!card) return;
    const layer = document.getElementById('hintLayer');
    const medians = mediansFor(card);
    if (q.kind === 'pinyin' || !medians || !layer) {
      toast(q.kind === 'pinyin' ? `Подсказка: ${card.pinyin}` : `Подсказка: ${card.hanzi}`);
      return;
    }
    const ctx = layer.getContext('2d');
    ctx.clearRect(0, 0, layer.width, layer.height);
    ctx.strokeStyle = 'rgba(201, 71, 61, 0.35)';
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokesForMedians(medians).forEach((stroke) => {
      ctx.beginPath();
      stroke.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    });
    layer.hidden = false;
  }

  function hideHintLayer() {
    const layer = document.getElementById('hintLayer');
    if (!layer) return;
    const ctx = layer.getContext('2d');
    ctx.clearRect(0, 0, layer.width, layer.height);
    layer.hidden = true;
  }

  function finishSession() {
    const now = Date.now();
    const live = cards.filter((c) => !c.archived);
    const nextDue = live.length ? Math.min(...live.map((c) => c.due || 0)) : 0;
    $('#doneSub').textContent = session.done
      ? `Проверено карточек: ${session.done} · правильно: ${session.correct}. ${nextDue ? `Следующая тренировка — ${SRS.describeDue(nextDue, now)}.` : ''}`
      : 'Вопросов пока нет.';
    go('done');
  }
  // =================== напоминания ===================
  async function scheduleNext(at) {
    await saveSetting('nextAt', at);
    renderScheduleState();
    armTimer(at);
    if (notifPermission() === 'granted') await armSystemTrigger(at);
  }

  function armTimer(at) {
    clearTimeout(window.__alarm);
    const ms = at - Date.now();
    if (ms > 0 && ms < 24 * 3600 * 1000) {
      window.__alarm = setTimeout(() => {
        if (Date.now() >= (settings.nextAt || 0)) fireReminder();
      }, Math.max(1000, ms));
    }
  }

  function armSystemTrigger(at) {
    return navigator.serviceWorker.ready
      .then((reg) => {
        if (!('showTrigger' in Notification.prototype)) return;
        return reg.showNotification('汉字: 60 секунд', {
          tag: 'hz-reminder',
          body: reminderBody(),
          icon: 'icons/icon-192.png',
          showTrigger: new TimestampTrigger(at),
          data: { url: './?from=reminder' },
        }).catch((e) => console.warn('showTrigger', e));
      })
      .catch(() => {});
  }

  function notifPermission() {
    return 'Notification' in window ? Notification.permission : 'unsupported';
  }

  function reminderBody() {
    const next = SRS.pickSession(cards, 1, Date.now(), (c) => !c.archived)[0];
    if (!next) return 'Добавь новое слово?';
    return `${next.hanzi}${next.pinyin ? ' · ' + next.pinyin : ''} — ${next.meaning}`;
  }

  async function fireReminder() {
    await saveSetting('lastNotifiedAt', Date.now());
    if (document.visibilityState === 'visible') {
      if (cards.filter((c) => !c.archived).length && !session.queue.length) startSession();
      await scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
      return;
    }
    if (notifPermission() === 'granted') {
      try {
        const reg = await navigator.serviceWorker.ready;
        await reg.showNotification('汉字: 60 секунд', {
          tag: 'hz-reminder', body: reminderBody(), icon: 'icons/icon-192.png',
          data: { url: './?from=reminder' },
        });
      } catch (e) { console.warn(e); }
    }
    await scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
  }

  // пока приложение открыто, проверяем время раз в 30 секунд
  setInterval(() => {
    if (!settings.nextAt) return;
    if (Date.now() >= settings.nextAt && Date.now() - settings.lastNotifiedAt > 60 * 1000) fireReminder();
  }, 30 * 1000);

  async function requestNotifications() {
    if (notifPermission() === 'unsupported') { toast('Этот браузер не поддерживает уведомления'); return; }
    if (notifPermission() === 'denied') {
      toast('Разреши уведомления в настройках Chrome для этого сайта');
      return;
    }
    const p = await Notification.requestPermission();
    renderSettings();
    if (p === 'granted') {
      toast('Уведомления включены');
      await scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
    }
  }

  function renderSettings() {
    const state = $('#notifState');
    const perm = notifPermission();
    if (perm === 'granted') {
      state.textContent = `Уведомления включены. Сайт позовёт раз в ${humanInterval()}.`;
      $('#btnNotif').textContent = 'Уведомления включены ✓';
      $('#btnTestNotif').hidden = false;
    } else if (perm === 'denied') {
      state.textContent = 'Уведомления запрещены. Chrome → ⚙ → Уведомления сайтов → разреши для этой страницы.';
      $('#btnNotif').textContent = 'Как разрешить';
      $('#btnTestNotif').hidden = true;
    } else {
      state.textContent = 'Пока выключены. Без них приложение не сможет позвать тебя, когда оно закрыто.';
      $('#btnNotif').textContent = 'Включить уведомления';
      $('#btnTestNotif').hidden = true;
    }
    $('#setInterval').value = String(settings.intervalMin);
    $('#setSize').value = String(settings.sessionSize);
    if ($('#setPinyinMode')) $('#setPinyinMode').value = settings.pinyinMode || 'both';
    if ($('#setTrainingMode')) $('#setTrainingMode').value = settings.trainingMode || 'mix';
    renderScheduleState();
  }

  function humanInterval() {
    const m = settings.intervalMin;
    if (m === 60) return 'час';
    return m < 60 ? `${m} минут` : `${m / 60} часа`;
  }

  function renderScheduleState() {
    const el = $('#scheduleState');
    if (!el) return;
    if (!settings.nextAt) { el.textContent = 'Следующее напоминание ещё не назначено.'; return; }
    const when = new Date(settings.nextAt);
    el.textContent = 'Следующее напоминание: ' +
      when.toLocaleString('ru-RU', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }

  // =================== карточка слова ===================
  // Шторка «Карточка» удалена — именно она перекрывала экран и «съедала» нажатия.
  function openCardSheet() { /* больше не используется */ }

  function closeSheet() { /* больше не используется */ }

  // =================== добавление ===================
  async function addCard(data) {
    const key = SRS.keyOf(data);
    const existing = cards.find((c) => SRS.keyOf(c) === key && !c.archived);
    if (existing) {
      const merged = { ...existing, ...data, id: existing.id };
      await storePut('cards', merged);
      const i = cards.findIndex((c) => c.id === existing.id);
      if (i >= 0) cards[i] = merged;
      return { updated: true, card: merged };
    }
    const now = Date.now();
    const card = {
      id: uid(),
      hanzi: data.hanzi,
      pinyin: data.pinyin || '',
      meaning: data.meaning || '',
      example_zh: data.example_zh || '',
      example_ru: data.example_ru || '',
      note: data.note || '',
      photo: data.photo || null,
      stage: 0, due: now, correct: 0, wrong: 0, archived: 0, createdAt: now,
    };
    await storePut('cards', card);
    cards.push(card);
    return { updated: false, card };
  }

  async function submitAdd(e) {
    e.preventDefault();
    const f = e.target;
    const hanzi = f.hanzi.value.trim();
    if (!hanzi) return;
    let photo = null;
    const file = f.photo.files && f.photo.files[0];
    if (file) photo = await shrinkImage(file);
    const res = await addCard({
      hanzi,
      pinyin: f.pinyin.value.trim(),
      meaning: f.meaning.value.trim(),
      example_zh: f.example_zh.value.trim(),
      example_ru: f.example_ru.value.trim(),
      note: f.note.value.trim(),
      photo,
    });
    const msg = $('#addMsg');
    msg.className = 'msg ok';
    msg.textContent = res.updated ? `«${hanzi}» уже было — обновила данные.` : `«${hanzi}» добавлено.`;
    f.reset();
    renderHome();
    setTimeout(() => go('home'), 700);
  }

  // =================== списком ===================
  function parseListText() {
    parsed = SRS.parseList($('#listText').value);
    const box = $('#parseResult');
    box.innerHTML = '';
    parsed.rows.forEach((r) => {
      const d = document.createElement('div');
      d.className = 'ok';
      d.textContent = `${r.hanzi}  ${r.pinyin || '—'}  ${r.meaning || ''}`;
      box.appendChild(d);
    });
    parsed.bad.forEach((b) => {
      const d = document.createElement('div');
      d.className = 'bad';
      d.textContent = `Строка ${b.line}: не разобрала «${b.text}» — раздели поля через |`;
      box.appendChild(d);
    });
    $('#importRow').hidden = parsed.rows.length === 0;
    $('#btnImport').textContent = `Добавить ${parsed.rows.length} слов`;
  }

  async function doImport() {
    let added = 0;
    let updated = 0;
    for (const r of parsed.rows) {
      const res = await addCard(r);
      if (res.updated) updated += 1; else added += 1;
    }
    $('#listText').value = '';
    $('#parseResult').innerHTML = '';
    $('#importRow').hidden = true;
    renderHome();
    toast(`Добавлено ${added}${updated ? `, обновлено ${updated}` : ''}`);
    go('home');
  }

  // =================== фото ===================
  async function handlePhotoFiles(files) {
    if (!files || !files.length) return;
    const file = files[0];
    if (file.size > 20 * 1024 * 1024) { toast('Фото слишком большое — сделай поменьше'); return; }
    pendingPhoto = await shrinkImage(file);
    const grid = $('#photoPreview');
    grid.innerHTML = '';
    const img = document.createElement('img');
    img.src = URL.createObjectURL(pendingPhoto);
    grid.appendChild(img);
    $('#formPhoto').hidden = false;
  }

  async function submitPhoto(e) {
    e.preventDefault();
    if (!pendingPhoto) return;
    const hanzi = $('#fPhotoHanzi').value.trim() || $('#fPhotoName').value.trim() || 'фото';
    const res = await addCard({
      hanzi,
      pinyin: '',
      meaning: $('#fPhotoMeaning').value.trim() || $('#fPhotoName').value.trim(),
      photo: pendingPhoto,
    });
    pendingPhoto = null;
    e.target.reset();
    $('#formPhoto').hidden = true;
    $('#photoPreview').innerHTML = '';
    renderHome();
    toast(res.updated ? 'Карточка с фото обновлена' : 'Фото добавлено');
    go('home');
  }

  // =================== календарь ===================
  function buildIcs() {
    const pad = (n) => String(n).padStart(2, '0');
    const fmt = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
    const now = new Date();
    const start = new Date(now.getTime() + 5 * 60 * 1000);
    const local = `${start.getFullYear()}${pad(start.getMonth() + 1)}${pad(start.getDate())}T${pad(start.getHours())}${pad(start.getMinutes())}00`;
    const hourly = Math.max(1, Math.round(settings.intervalMin / 60));
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//hz-hourly//RU',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      `UID:${uid()}@hz-hourly`,
      `DTSTAMP:${fmt(now)}`,
      `DTSTART:${local}`,
      `DURATION:PT${settings.intervalMin}M`,
      `RRULE:FREQ=HOURLY;INTERVAL=${hourly}`,
      'SUMMARY:汉字 60 секунд — повторение слов',
      'DESCRIPTION:Открой приложение и повтори 3-5 карточек.',
      'BEGIN:VALARM',
      'TRIGGER:PT0M',
      'ACTION:DISPLAY',
      'DESCRIPTION:汉字: 60 секунд',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  }

  function downloadIcs() {
    const blob = new Blob([buildIcs()], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '汉字-каждый-час.ics';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Файл сохранён → открой его → «Добавить в Google Календарь»');
  }

  // =================== копия ===================
  function exportJson() {
    const dump = {
      app: 'hz-hourly',
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: { ...settings },
      cards: cards.map((c) => ((c.photo && typeof c.photo !== 'string') ? { ...c, photo: null } : c)),
    };
    const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `汉字-копия-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('Копия сохранена в «Загрузки»');
  }

  async function importJsonFile(file) {
    const text = await file.text();
    let dump;
    try { dump = JSON.parse(text); } catch (e) { toast('Файл повреждён или это не копия'); return; }
    const list = Array.isArray(dump) ? dump : dump.cards;
    if (!Array.isArray(list)) { toast('В файле нет карточек'); return; }
    let n = 0;
    for (const c of list) {
      if (!c || !c.hanzi) continue;
      const card = { ...c, id: c.id || uid(), hanzi: String(c.hanzi) };
      await storePut('cards', card);
      const i = cards.findIndex((x) => x.id === card.id);
      if (i >= 0) cards[i] = card; else cards.push(card);
      n += 1;
    }
    if (dump.settings && typeof dump.settings === 'object') {
      for (const [k, v] of Object.entries(dump.settings)) {
        if (k in DEFAULT_SETTINGS) await saveSetting(k, v);
      }
    }
    renderHome();
    toast(`Восстановлено карточек: ${n}`);
  }

  async function wipeAll() {
    await tx('cards', 'readwrite', (s) => s.clear());
    await tx('settings', 'readwrite', (s) => s.clear());
    location.reload();
  }

  // =================== обработчики ===================
  // защита: если элемента нет, не падаем и не теряем остальные обработчики
  const on = (sel, evt, fn) => { const el = $(sel); if (el) el.addEventListener(evt, fn); };

  function bind() {
    // Делегирование: даже если какой-то элемент не найден, кнопки продолжают работать.
    document.addEventListener('click', (e) => {
      const target = e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement);
      if (!target || !target.closest) return;
      const nav = target.closest('[data-go]');
      if (nav) { e.preventDefault(); go(nav.dataset.go); return; }

      const btn = target.closest(
        '#btnStart, #btnStartBottom, #btnEndSession, #btnCheck, #btnNext, #btnErase, #btnUndo, #btnHint, '
        + '#btnParseList, #btnImport, #btnPhotoCancel, #btnNotif, #btnTestNotif, #btnIcs, '
        + '#btnExport, #btnImportFile',
      );
      if (!btn) return;
      switch (btn.id) {
        case 'btnStart':
        case 'btnStartBottom': startSession(); return;
        case 'btnEndSession': finishSession(); break;
        case 'btnCheck': checkAnswer(); break;
        case 'btnNext': nextQuestion(); break;
        case 'btnErase': erasePad(); lastAction = null; break;
        case 'btnUndo': undoLast(); break;
        case 'btnHint': showHint(); break;
        case 'btnParseList': parseListText(); break;
        case 'btnImport': doImport(); break;
        case 'btnPhotoCancel':
          pendingPhoto = null;
          $('#formPhoto').hidden = true;
          $('#photoPreview').innerHTML = '';
          break;
        case 'btnNotif': requestNotifications(); break;
        case 'btnTestNotif': fireReminder(); break;
        case 'btnIcs': downloadIcs(); break;
        case 'btnExport': exportJson(); break;
        case 'btnImportFile': $('#importFile').click(); break;
        default: break;
      }
    });

    // панель тонов: кнопки с гласными и знаком тона
    document.addEventListener('click', (e) => {
      const target = e.target && e.target.nodeType === 1 ? e.target : (e.target && e.target.parentElement);
      if (!target || !target.closest) return;
      const toneBtn = target.closest('.tone-btn');
      if (toneBtn) {
        e.preventDefault();
        if (toneBtn.id === 'btnBackspace') { backspacePinyin(); return; }
        applyTone(toneBtn.dataset.base, Number(toneBtn.dataset.tone));
        return;
      }
      const choiceBtn = target.closest('.choice-btn');
      if (choiceBtn) {
        e.preventDefault();
        chooseOption(choiceBtn.dataset.value);
      }
    });

    on('#setPinyinMode', 'change', (e) => saveSetting('pinyinMode', e.target.value));
    on('#setTrainingMode', 'change', (e) => saveSetting('trainingMode', e.target.value));

    // письмо от руки: холст подключается один раз, дальше — кнопки
    initPad();

    on('#formAdd', 'submit', submitAdd);
    on('#photoInput', 'change', (e) => handlePhotoFiles(e.target.files));
    on('#formPhoto', 'submit', submitPhoto);
    on('#setInterval', 'change', async (e) => {
      await saveSetting('intervalMin', Number(e.target.value));
      await scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
      toast('Напоминание перенесено');
    });
    on('#setSize', 'change', (e) => saveSetting('sessionSize', e.target.value === 'all' ? 'all' : Number(e.target.value)));
    on('#importFile', 'change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) importJsonFile(f);
      e.target.value = '';
    });
    on('#setWipe', 'change', (e) => {
      if (!e.target.checked) return;
      if (confirm('Удалить все слова и прогресс?')) wipeAll();
      else e.target.checked = false;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      renderHome();
      if (settings.nextAt && Date.now() >= settings.nextAt && Date.now() - settings.lastNotifiedAt > 60 * 1000) {
        fireReminder();
      }
    });
  }

  // =================== старт ===================
  // Пути запуска для экрана диагностики (на телефоне консоли нет)
  const trace = [];
  const step = (name) => { trace.push(name); };

  async function init() {
    step('bind');
    bind();
    try {
      step('sw');
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw', e));
      }
      step('loadAll');
      await loadAll();
      step('settings');
      await saveSetting('installedAt', settings.installedAt || Date.now());
      step('render');
      window.__HZ_READY__ = true;
      renderHome();
      go('home');
      step('done');

      if (new URLSearchParams(location.search).get('from') === 'reminder') {
        history.replaceState({}, '', location.pathname);
        startSession();
      } else if (cards.filter((c) => !c.archived).length && !settings.nextAt) {
        await scheduleNext(Date.now() + settings.intervalMin * 60 * 1000);
      }
    } catch (e) {
      console.error(e);
      showStartupError(e);
    }
  }

  function showStartupError(e) {
    lastError = { message: String((e && e.message) || e), step: trace[trace.length - 1] || '?' };
    const sub = $('#homeSub');
    if (!sub) return;
    let why = 'Не удалось загрузить данные.';
    const protocol = String(location.protocol);
    if (protocol === 'http:') {
      why = 'Не удалось загрузить данные. Проверьте, что ноутбук включён, '
        + 'что телефон в той же Wi-Fi и нет VPN.';
    }
    sub.innerHTML = `${why}<br><br>Ошибка: <b>${escapeHtml(lastError.message)}</b><br>`
      + `Шаг: ${escapeHtml(lastError.step)} · ${escapeHtml(protocol)}<br>`
      + `<small>Скопируйте эту строку и пришлите её.</small>`;
    sub.style.color = 'var(--red-dark)';
  }

  let lastError = null;

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  window.addEventListener('beforeunload', releaseUrls);

  // Для проверок: состояние приложения доступно только в тестах
  if (window.__HZ_TEST__) {
    const hook = window.__HZ_TEST__;
    Object.assign(hook, {
      init, loadAll, startSession, checkAnswer, nextQuestion, showHint, erasePad, finishSession, renderSessionCard, initPad,
      mediansOf(card) { return mediansFor(card); },
      submitAdd, parseListText, doImport, submitPhoto, exportJson, importJsonFile,
      buildIcs, saveSetting, scheduleNext, reasonAbout: reminderBody,
      chooseOption, applyTone, backspacePinyin, undoLast,
      debug: { db, tx, all, put },
      setPendingPhoto(v) { pendingPhoto = v; },
      getPad() { return pad; },
      setPadStrokes(s) { if (pad) { pad.strokes = s; drawPad(); } },
      get pad() { return pad; },
      get currentQuestion() { return currentQuestion; },
    });
    Object.defineProperties(hook, {
      cards: { get: () => cards, configurable: true },
      settings: { get: () => settings, configurable: true },
      session: { get: () => session, configurable: true },
      parsed: { get: () => parsed, configurable: true },
    });
  }

  document.addEventListener('DOMContentLoaded', init);
  // если app.js подключили после DOMContentLoaded — стартуем сразу
  if (document.readyState !== 'loading') setTimeout(init, 0);
})();
