const $ = (id) => document.getElementById(id);
const audio = $("audio");
const state = {
  songs: [],
  song: null,
  score: null,
  view: "library",
  variant: "melody",
  chordMode: "lyrics",
  source: "original",
  transpose: 0,
  edit: false,
  search: "",
  loop: null,
  selected: null,
  activeBar: -1,
  activeChord: -1,
  dictionaryFilter: "all",
  file: null,
  editTarget: null,
  cacheVersion: 0,
  playingSince: null,
  playingSongId: null,
  pollBusy: false,
};
const PITCHES = [
  "C",
  "C#",
  "D",
  "Eb",
  "E",
  "F",
  "F#",
  "G",
  "Ab",
  "A",
  "Bb",
  "B",
];
const VARIANTS = {
  chords: "弹唱和弦谱",
  melody: "入门旋律谱",
  fingerstyle: "进阶指弹谱",
};
const SECTION_NAMES = { intro: "前奏", interlude: "间奏", outro: "尾奏" };
const VIEW_NAMES = {
  library: "我的曲谱",
  favorites: "收藏",
  practice: "练习记录",
  dictionary: "和弦字典",
};
const STAGES = [
  [5, "读取音频"],
  [12, "分离人声与伴奏"],
  [57, "检测和弦与节拍"],
  [67, "识别旋律音符"],
  [77, "自动编配与指法校验"],
  [91, "生成乐谱和示范音频"],
  [96, "识别弹唱歌词"],
];

const escapeHTML = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ],
  );
const formatTime = (seconds = 0) =>
  `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.floor(Math.max(0, seconds) % 60)).padStart(2, "0")}`;
const formatChordTime = (seconds = 0) =>
  `${formatTime(seconds)}.${Math.floor((seconds % 1) * 10)}`;
const asset = (name, song = state.song) =>
  `/media/${encodeURIComponent(song.id)}/${name}`;
const displayChord = (chord) => {
  const minor = chord.endsWith("m");
  const index = PITCHES.indexOf(minor ? chord.slice(0, -1) : chord);
  return index < 0
    ? chord
    : PITCHES[(index + state.transpose + 12) % 12] + (minor ? "m" : "");
};

async function request(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok)
    throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function jsonRequest(path, method, body) {
  return request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

let toastTimer;
function toast(message, error = false) {
  const element = $("toast");
  element.textContent = message;
  element.className = `toast${error ? " error" : ""}`;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    element.hidden = true;
  }, 3800);
}

function cover(song, classes = "") {
  return `<div class="cover ${classes}${song.cover ? " has-image" : ""}" ${song.cover ? `style="background-image:url('${asset("cover.jpg", song)}')"` : ""}>${song.cover ? "" : "♪"}</div>`;
}

function chordDiagram(name, shapes = state.score?.shapes) {
  const shape = shapes?.[name];
  if (!shape) return '<span class="text-small">—</span>';
  const highest = Math.max(...shape);
  const positive = shape.filter((fret) => fret > 0);
  const base = highest > 5 ? Math.min(...positive) - 1 : 0;
  return `<div class="diagram" aria-label="${escapeHTML(name)} 指法 ${shape.join(" ")}">${Array.from(
    { length: 4 },
    (_, index) => {
      const x = 13 + index * 18.7;
      const fret = shape[index];
      return `<span class="wire" style="left:${x}px"></span><span class="str" style="left:${x}px">${"GCEA"[index]}</span>${fret === 0 ? `<span class="open" style="left:${x}px"></span>` : `<span class="dot" style="left:${x}px;top:${19 + (fret - base - 0.5) * 11.2}px"></span>`}`;
    },
  ).join(
    "",
  )}${Array.from({ length: 6 }, (_, index) => `<span class="fret-line ${index === 0 ? "nut" : ""}" style="--y:${19 + index * 11.2}px"></span>`).join("")}</div>`;
}

function renderSidebar() {
  $("songCount").textContent = state.songs.length;
  $("recentSongs").innerHTML =
    state.songs
      .slice(0, 12)
      .map(
        (song) =>
          `<button class="recent ${state.song?.id === song.id ? "active" : ""}" data-song="${song.id}">${cover(song)}<span class="recent-text"><strong>${escapeHTML(song.title)}</strong><small>${song.status === "ready" ? escapeHTML(song.artist) : escapeHTML(song.stage)}</small></span>${song.status === "processing" || song.status === "queued" ? `<span class="view-label">${song.progress}%</span>` : ""}</button>`,
      )
      .join("") ||
    '<span class="view-label" style="padding:9px">还没有歌曲</span>';
  document.querySelectorAll(".nav-item").forEach((button) => {
    button.classList.toggle(
      "active",
      button.dataset.view === (state.view === "song" ? "library" : state.view),
    );
  });
  $("recentSongs")
    .querySelectorAll("[data-song]")
    .forEach((button) =>
      button.addEventListener("click", () => openSong(button.dataset.song)),
    );
}

function renderBreadcrumbs() {
  $("breadcrumbs").innerHTML =
    state.view === "song" && state.song
      ? `<span>我的曲谱</span>　/　<strong>${escapeHTML(state.song.title)}</strong>`
      : `<strong>${VIEW_NAMES[state.view] || "我的曲谱"}</strong>`;
}

function render() {
  renderSidebar();
  renderBreadcrumbs();
  if (state.view === "song") renderSong();
  else if (state.view === "practice") renderPractice();
  else if (state.view === "dictionary") renderDictionary();
  else renderLibrary();
}

function showView(view) {
  state.view = view;
  state.search = "";
  $("searchInput").value = "";
  $("mobileSearchInput").value = "";
  $("sidebar").classList.remove("open");
  render();
  window.scrollTo(0, 0);
}

function renderLibrary() {
  let songs = state.songs.filter(
    (song) => state.view !== "favorites" || song.favorite,
  );
  const query = state.search.trim().toLowerCase();
  if (query)
    songs = songs.filter((song) =>
      `${song.title} ${song.artist}`.toLowerCase().includes(query),
    );
  $("content").innerHTML =
    `<div class="library-title"><div><h1>${VIEW_NAMES[state.view] || "我的曲谱"}</h1><p>${songs.length} 首歌曲 · 本地谱库</p></div><button class="button primary" id="libraryImport">＋ 导入歌曲</button></div>${songs.length ? `<div class="library-grid">${songs.map((song) => `<article class="library-card" data-song="${song.id}" tabindex="0" role="button" aria-label="打开 ${escapeHTML(song.title)}">${cover(song)}<button class="library-fav ${song.favorite ? "active" : ""}" data-favorite="${song.id}" title="收藏">${song.favorite ? "♥" : "♡"}</button><h3>${escapeHTML(song.title)}</h3><p>${escapeHTML(song.artist)}</p><span class="chip">${song.status === "ready" ? `${song.key} · ${song.bpm} BPM · ${formatTime(song.duration)}` : escapeHTML(song.stage)}</span></article>`).join("")}</div>` : `<div class="empty"><div class="empty-icon">${state.view === "favorites" ? "♡" : "♫"}</div><h2>${query ? "没有找到匹配的歌曲" : state.view === "favorites" ? "还没有收藏的乐谱" : "你的曲谱库还是空的"}</h2><p>${query ? "试试其他歌曲或歌手名称。" : state.view === "favorites" ? "在任意歌曲中点击收藏，之后可以在这里继续练习。" : "导入一首 MP3，自动生成可以播放和编辑的尤克里里谱。"}</p>${!query && state.view !== "favorites" ? '<button class="button primary" id="emptyImport">＋ 导入第一首歌曲</button>' : ""}</div>`}`;
  $("libraryImport")?.addEventListener("click", openUpload);
  $("emptyImport")?.addEventListener("click", openUpload);
  document.querySelectorAll(".library-card").forEach((card) => {
    card.addEventListener("click", () => openSong(card.dataset.song));
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter") openSong(card.dataset.song);
    });
  });
  document.querySelectorAll("[data-favorite]").forEach((button) =>
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleFavorite(button.dataset.favorite);
    }),
  );
}

function renderPractice() {
  const songs = state.songs
    .filter((song) => (song.practiceSeconds || 0) > 0)
    .sort((a, b) => b.practiceSeconds - a.practiceSeconds);
  const seconds = songs.reduce((sum, song) => sum + song.practiceSeconds, 0);
  $("content").innerHTML =
    `<div class="library-title"><div><h1>练习记录</h1><p>每次播放乐谱都计入本机练习时间</p></div></div><div class="practice-summary"><div class="metric"><span>累计练习（分钟）</span><strong>${(seconds / 60).toFixed(1)}</strong></div><div class="metric"><span>练习歌曲</span><strong>${songs.length}</strong></div></div>${songs.length ? `<div class="practice-table">${songs.map((song) => `<div class="practice-line" data-song="${song.id}">${cover(song)}<strong>${escapeHTML(song.title)}</strong><span>${(song.practiceSeconds / 60).toFixed(1)} 分钟</span><span>›</span></div>`).join("")}</div>` : '<div class="empty"><div class="empty-icon">◷</div><h2>开始第一次练习</h2><p>打开一首曲谱，点击播放，练习记录会自动保存。</p></div>'}`;
  document
    .querySelectorAll(".practice-line")
    .forEach((element) =>
      element.addEventListener("click", () => openSong(element.dataset.song)),
    );
}

async function renderDictionary() {
  const shapes = state.score?.shapes || (await request("/api/chords"));
  if (state.view !== "dictionary") return;
  $("content").innerHTML =
    `<div class="library-title"><div><h1>和弦字典</h1><p>标准高 G · G C E A</p></div></div><div class="dictionary-filter">${[
      ["all", "全部"],
      ["major", "大三和弦"],
      ["minor", "小三和弦"],
    ]
      .map(
        ([id, label]) =>
          `<button class="button secondary ${state.dictionaryFilter === id ? "active" : ""}" data-filter="${id}">${label}</button>`,
      )
      .join("")}</div><div class="dictionary-grid">${Object.entries(shapes)
      .filter(
        ([name]) =>
          state.dictionaryFilter === "all" ||
          (state.dictionaryFilter === "minor") === name.endsWith("m"),
      )
      .map(
        ([name, shape]) =>
          `<div class="dictionary-card"><h3>${name}</h3>${chordDiagram(name, shapes)}<div class="fr">${shape.join(" ")}</div></div>`,
      )
      .join("")}</div>`;
  document.querySelectorAll("[data-filter]").forEach((button) =>
    button.addEventListener("click", () => {
      state.dictionaryFilter = button.dataset.filter;
      renderDictionary();
    }),
  );
}

function songHeader(song) {
  const ready = song.status === "ready";
  const exports = ready
    ? `<div class="export-wrap"><button class="button secondary" id="exportToggle">⇩ 导出</button><div class="export-menu" id="exportMenu" hidden>
    <a href="${asset(`${state.variant}.pdf`)}" download="${escapeHTML(song.title)}-${VARIANTS[state.variant]}.pdf">PDF 打印谱</a>
    ${state.variant !== "chords" ? `<a href="${asset(`${state.variant}.gp5`)}" download>Guitar Pro 谱</a><a href="${asset(`${state.variant}.mid`)}" download>MIDI 文件</a><a href="${asset(`${state.variant}.mp3`)}" download>示范 MP3</a>` : state.score?.lyrics?.length ? `<a href="${asset("lyrics.pdf")}" download="${escapeHTML(song.title)}-歌词和弦谱.pdf">歌词和弦 PDF</a>` : ""}</div></div>`
    : "";
  return `<div class="song-header">
    ${cover(song, "header-cover")}
    <div class="song-title"><h1>${escapeHTML(song.title)}</h1><p class="artist">${escapeHTML(song.artist)}</p>
      <div class="metadata">${ready ? `<span class="chip">尤克里里 · 高 G</span><span class="chip">${escapeHTML(song.key)} 调</span><span class="chip">${song.bpm} BPM</span><span class="chip">4/4</span><span>${formatTime(song.duration)}</span>` : `<span class="chip">${escapeHTML(song.stage)}</span>`}</div>
    </div>
    <div class="header-actions"><button class="button secondary favorite ${song.favorite ? "active" : ""}" id="songFavorite">${song.favorite ? "♥ 已收藏" : "♡ 收藏"}</button>${exports}</div>
  </div>`;
}

function renderProgress(song) {
  const failed = song.status === "failed";
  const current = STAGES.findLastIndex(([start]) => song.progress >= start);
  return `<div class="progress-panel"><h2>${failed ? "转谱未完成" : "正在生成你的尤克里里谱"}</h2><p>${failed ? "修正问题后可以继续使用原文件重试。" : "处理在本机进行。你可以先浏览其他曲谱，任务会继续执行。"}</p>${failed ? `<div class="error-box">${escapeHTML(song.error || "转谱失败")}</div><button class="button primary" id="retrySong">重新转谱</button>` : `<div class="progress-track"><div style="width:${song.progress}%"></div></div><div class="progress-caption"><span>${escapeHTML(song.stage)}</span><strong>${song.progress}%</strong></div><div class="stages">${STAGES.map(([_, label], index) => `<div class="stage ${index < current ? "done" : index === current ? "now" : ""}"><i>${index < current ? "✓" : index === current ? "·" : ""}</i>${label}</div>`).join("")}</div>`}</div>`;
}

function lyricsMode() {
  return state.variant === "chords" && state.chordMode === "lyrics";
}

function lyricsVisible() {
  return lyricsMode() && !!state.score?.lyrics?.length;
}

function awaitingLyrics(song = state.song) {
  return ["queued", "processing"].includes(song?.lyricsStatus);
}

function lyricsEmpty() {
  const loading = awaitingLyrics();
  const message = loading
    ? state.song.lyricsStage
    : state.song.lyricsError ||
      (state.song.lyricsStage === "未识别到清晰歌词"
        ? state.song.lyricsStage
        : "从原曲识别歌词，或导入带时间戳的 LRC。");
  return `<div class="lyrics-empty"><h3>${loading ? "正在识别歌词" : "这首歌还没有歌词"}</h3>
    <p>${escapeHTML(message)}${loading ? ` · ${state.song.lyricsProgress || 0}%` : ""}</p>
    <div class="lyrics-empty-actions"><button class="button small primary" id="recognizeLyrics" ${loading ? "disabled" : ""}>${loading ? "识别中" : state.song.lyricsStatus === "failed" ? "重试识别" : "自动识别歌词"}</button>
    <button class="button small secondary" id="importLyrics" ${loading ? "disabled" : ""}>导入 LRC</button></div></div>`;
}

function scoreWorkspace() {
  const isChord = state.variant === "chords";
  const lyrics = lyricsVisible();
  const sections = lyrics
    ? singalongRanges().filter((line) => line.kind in SECTION_NAMES).length
    : 0;
  const subtitle = isChord
    ? lyrics
      ? `${state.score.lyrics.length} 行歌词${sections ? ` · ${sections} 段伴奏` : ""}${singalongRanges().some((line) => line.kind === "lyric" && !line.words?.length) ? " · 无逐字时间戳的行按句估算换弦" : ""}`
      : `${state.score.chords.length} 段和弦 · ${lyricsMode() ? "弹唱歌词" : "点击跟弹"}`
    : `${state.score[state.variant].bars.length} 小节 · ${state.score[state.variant].notes} 个音符 · ${state.variant === "melody" ? "0–5 品" : "0–15 品"}`;
  const tabs = Object.entries(VARIANTS)
    .map(
      ([id, name]) =>
        `<button class="tab ${id === state.variant ? "active" : ""}" data-variant="${id}">${name}</button>`,
    )
    .join("");
  const chordTools = `<button class="button small secondary ${lyricsMode() ? "active" : ""}" id="lyricsMode">${lyricsMode() ? "和弦图" : "歌词与和弦"}</button>
    <div class="stepper"><button id="transposeDown" title="降半音">−</button><span id="transposeAmount">${state.transpose >= 0 ? "+" : ""}${state.transpose}</span><button id="transposeUp" title="升半音">+</button></div>`;
  return `<div class="variant-tabs">${tabs}</div>
    <div class="score-layout${lyrics ? " lyrics-layout" : ""}">
      <section class="paper">
        <div class="score-toolbar">
          <div><h2>${VARIANTS[state.variant]}</h2><div class="sub">${subtitle}</div></div>
          <div class="toolbar-actions">${isChord ? chordTools : ""}
            ${!lyricsMode() || lyrics ? `<button class="button small secondary ${state.edit ? "active" : ""}" id="editMode">${lyrics ? "✎ 校对歌词" : state.edit ? "✓ 完成编辑" : "✎ 编辑乐谱"}</button>` : ""}
          </div>
        </div>
        <div class="score-main ${state.variant} ${state.edit ? "edit-mode" : ""}" id="scoreMain">${isChord ? (lyricsMode() ? (lyrics ? lyricsGrid() : lyricsEmpty()) : chordGrid()) : measureGrid()}</div>
      </section>
      <aside class="side-stack">${practicePanel()}${chordPanel()}${tuningPanel()}</aside>
    </div>`;
}

function renderSong() {
  const song = state.song;
  if (!song) return renderLibrary();
  $("content").innerHTML =
    songHeader(song) +
    (song.status !== "ready"
      ? renderProgress(song)
      : state.score
        ? scoreWorkspace()
        : '<div class="progress-panel"><p>正在加载乐谱…</p></div>');
  $("songFavorite")?.addEventListener("click", () => toggleFavorite(song.id));
  $("exportToggle")?.addEventListener("click", (event) => {
    event.stopPropagation();
    $("exportMenu").hidden = !$("exportMenu").hidden;
  });
  $("retrySong")?.addEventListener("click", async () => {
    try {
      state.song = await jsonRequest(`/api/songs/${song.id}/retry`, "POST", {});
      mergeSong(state.song);
      render();
    } catch (error) {
      toast(error.message, true);
    }
  });
  if (!state.score || song.status !== "ready") return;
  document
    .querySelectorAll("[data-variant]")
    .forEach((button) =>
      button.addEventListener("click", () =>
        switchVariant(button.dataset.variant),
      ),
    );
  $("editMode")?.addEventListener("click", () => {
    if (lyricsVisible()) return openLyricsEditor();
    state.edit = !state.edit;
    renderSong();
    if (state.edit) toast("点击谱面音符或和弦进行修改");
  });
  $("lyricsMode")?.addEventListener("click", () => {
    state.chordMode = lyricsMode() ? "grid" : "lyrics";
    state.edit = false;
    state.loop = null;
    state.selected = null;
    renderSong();
    updatePlayerButtons();
  });
  $("recognizeLyrics")?.addEventListener("click", async () => {
    $("recognizeLyrics").disabled = true;
    try {
      mergeSong(
        await jsonRequest(
          `/api/songs/${state.song.id}/recognize-lyrics`,
          "POST",
          {},
        ),
      );
      renderSong();
    } catch (error) {
      toast(error.message, true);
      if ($("recognizeLyrics")) $("recognizeLyrics").disabled = false;
    }
  });
  $("importLyrics")?.addEventListener("click", openLyricsEditor);
  $("transposeDown")?.addEventListener("click", () => transpose(-1));
  $("transposeUp")?.addEventListener("click", () => transpose(1));
  $("loopCurrent")?.addEventListener("click", toggleLoop);
  $("resetTranspose")?.addEventListener("click", () => {
    state.transpose = 0;
    renderSong();
  });
  $("sidePrevious")?.addEventListener("click", () => stepScore(-1));
  $("sideNext")?.addEventListener("click", () => stepScore(1));
  $("scoreMain")
    ?.querySelectorAll("[data-start]")
    .forEach((element) => {
      const activate = () => {
        if (state.edit && element.dataset.chordIndex !== undefined)
          return openChordEditor(Number(element.dataset.chordIndex));
        selectRange(Number(element.dataset.start), Number(element.dataset.end));
      };
      element.addEventListener("click", activate);
      if (element.classList.contains("lyric-row"))
        element.addEventListener("keydown", (event) => {
          if (event.key === "Enter") activate();
        });
    });
  $("scoreMain")
    ?.querySelectorAll("[data-fret]")
    .forEach((element) =>
      element.addEventListener("click", (event) => {
        if (!state.edit) return;
        event.stopPropagation();
        openNoteEditor(element.dataset);
      }),
    );
  document.querySelectorAll("[data-jump-chord]").forEach((button) =>
    button.addEventListener("click", () => {
      const entry = state.score.chords.find(
        (chord) => (state.variant === "chords" ? displayChord(chord.chord) : chord.chord) === button.dataset.jumpChord,
      );
      if (entry) selectRange(entry.start, entry.end);
    }),
  );
  state.activeBar = null;
  state.activeChord = -1;
  updateHighlight(false);
}

function chordAt(time) {
  const chords = state.score?.chords || [];
  return chords.findLast((chord) => chord.start <= time + 0.02) || chords[0];
}

function chordGrid() {
  return `<div class="chords-grid">${state.score.chords
    .map((chord, index) => {
      const name = displayChord(chord.chord);
      return `<div class="chord-tile" data-chord-index="${index}" data-start="${chord.start}" data-end="${chord.end}"><span class="chord-name">${name}</span>${chordDiagram(name)}<span class="fr">${state.score.shapes[name].join(" ")}</span><span class="chord-range">${formatChordTime(chord.start)} – ${formatChordTime(chord.end)}</span></div>`;
    })
    .join("")}</div>`;
}

function singalongRanges() {
  if (state.score.singalong) return state.score.singalong;
  return (state.score.lyrics || []).map((line, index, lines) => ({
    ...line,
    kind: "lyric",
    end: Math.min(
      line.end ?? state.song.duration,
      lines[index + 1]?.start ?? state.song.duration,
    ),
  }));
}

function instrumentalRow(section) {
  const title = SECTION_NAMES[section.kind];
  const chords = state.score.chords.filter(
    (chord) => chord.start < section.end && chord.end > section.start,
  );
  return `<div class="lyric-row instrumental-row" role="button" tabindex="0" aria-label="${title} ${formatChordTime(section.start)} 至 ${formatChordTime(section.end)}" data-kind="${section.kind}" data-start="${section.start}" data-end="${section.end}">
    <div class="section-heading"><strong>${title}${section.tab ? " · 拨弦" : ""}</strong>${section.tab ? "<span>按音符位置拨弦，同列一起拨</span>" : ""}</div>
    ${section.tab ? measureGrid(section.tab, true) : `<div class="section-chords"><span>此段暂无可用四线谱</span>${chords
      .map((chord) => {
        const start = Math.max(chord.start, section.start);
        const end = Math.min(chord.end, section.end);
        const beats = Math.max(
          0.5,
          Math.round(((end - start) * state.song.bpm) / 30) / 2,
        );
        return `<span class="section-chord" data-play-chord-start="${start}" data-play-chord-end="${end}" title="${formatChordTime(start)}–${formatChordTime(end)}"><b>${displayChord(chord.chord)}</b><small>${beats}拍</small></span>`;
      })
      .join("")}</div>`}
  </div>`;
}

function lyricsGrid() {
  return `<div class="right-hand-guide"><strong id="rightHandMode">右手提示</strong><span>拨弦：G 拇指 p · C 食指 i · E 中指 m · A 无名指 a</span><span>↓ 下扫：食指从 G 弦扫到 A 弦，按标记进入或换和弦</span></div><div class="lyrics-list">${singalongRanges()
    .map((line) => {
      if (line.kind in SECTION_NAMES) return instrumentalRow(line);
      const parts = line.parts || [{ text: line.text, chords: [] }];
      return `<div class="lyric-row" role="button" tabindex="0" data-start="${line.start}" data-end="${line.end}">
        ${line.sweep ? '<span class="sweep-entry">↓ 进入扫弦</span>' : ''}<div class="lyric-phrase">${parts.map((part) => `<span class="lyric-part"><span class="lyric-chords">${part.chords.map((change) => `<b data-play-chord-start="${change.start}" data-play-chord-end="${change.end}" title="${formatChordTime(change.start)}">${displayChord(change.chord)}${change.attack ? '<span class="sweep-arrow" aria-label="下扫">↓</span>' : ''}</b>`).join("")}</span><span class="lyric-words">${escapeHTML(part.text)}</span></span>`).join("")}</div>
      </div>`;
    })
    .join("")}</div>`;
}

function measureGrid(tab = state.score[state.variant], inline = false) {
  const noteTag = inline ? "span" : "button";
  return `<div class="measure-grid${inline ? " section-tab" : ""}">${tab.bars
    .map((bar) => {
      const chord = chordAt(bar.start);
      const beats = bar.beats
        .map((beat) => {
          const fraction = Math.max(
            0,
            (beat.start - bar.start) / Math.max(0.001, bar.duration),
          );
          const left = 4 + Math.min(1, fraction) * 92;
          return (
            beat.notes
              .map(
                (note) =>
                  `<${noteTag} class="fret-note" title="${tab.strings[note.string - 1]} 弦 ${note.fret} 品${inline ? ` · 右手 ${"amip"[note.string - 1]}` : ""}" style="left:${left}%;top:${13 + (note.string - 1) * 15}px" ${inline ? "" : `data-bar="${bar.index}" data-beat="${beat.index}" data-note="${note.index}" data-fret="${note.fret}"`} data-note-start="${beat.start}" data-note-end="${beat.start + beat.duration}">${note.fret}</${noteTag}>`,
              )
              .join("") +
            (beat.notes.length
              ? `<span class="note-value" style="left:${left}%">${beat.value >= 16 ? "♬" : beat.value >= 8 ? "♪" : "♩"}</span>`
              : "")
          );
        })
        .join("");
      return `<div class="measure" ${inline ? "" : `data-bar-number="${bar.index}" data-start="${bar.start}" data-end="${bar.start + bar.duration}"`}><div class="bar-heading"><span>${bar.index}</span><span class="bar-chord">${chord ? chord.chord : ""}</span></div><div class="measure-body">${tab.strings.map((name, index) => `<span class="string-label" style="top:${13 + index * 15}px">${name}</span><span class="string-line" style="top:${13 + index * 15}px"></span>`).join("")}<span class="bar-edge start"></span><span class="bar-edge end"></span>${beats}</div>${inline ? "" : `<div class="measure-time">${formatTime(bar.start)}</div>`}</div>`;
    })
    .join("")}</div>`;
}

function practicePanel() {
  const label = lyricsVisible()
    ? "段落"
    : state.variant === "chords"
      ? "和弦"
      : "小节";
  return `<section class="side-card"><h3>练习控制<span>同步播放</span></h3><div class="practice-row"><span>当前${label}</span><div class="stepper"><button id="sidePrevious">‹</button><span id="sideBar">1</span><button id="sideNext">›</button></div></div><div class="practice-row"><span>播放速度</span><strong id="sideSpeed">${Number(audio.playbackRate || 1)}×</strong></div><div class="practice-row"><span>单段循环</span><button class="button small secondary ${state.loop ? "active" : ""}" id="loopCurrent">${state.loop ? "已开启" : "开启循环"}</button></div>${state.variant === "chords" ? `<div class="practice-row"><span>和弦显示移调</span><button class="button small secondary" id="resetTranspose">${state.transpose === 0 ? "原调" : "恢复原调"}</button></div><p class="tip-text">和弦移调仅调整谱面显示，原曲仍按原调播放。</p>` : '<p class="tip-text">点击任意小节即可跳转，按空格开始或暂停。</p>'}</section>`;
}

function chordPanel() {
  const names = [...new Set(state.score.chords.map(({ chord }) => state.variant === "chords" ? displayChord(chord) : chord))];
  return `<section class="side-card chord-reference"><h3>本曲和弦指法<span>G C E A</span></h3><div class="chord-reference-grid">${names.map((name) => `<button data-jump-chord="${escapeHTML(name)}"><strong>${escapeHTML(name)}</strong>${chordDiagram(name)}</button>`).join("")}</div></section>`;
}

function tuningPanel() {
  return `<section class="side-card"><h3>标准调弦<span>High G</span></h3><div class="tuning">${[
    ["G", "G4"],
    ["C", "C4"],
    ["E", "E4"],
    ["A", "A4"],
  ]
    .map(([letter, note]) => `<div><b>${letter}</b><span>${note}</span></div>`)
    .join(
      "",
    )}</div><p class="tip-text">四线谱从上到下为 A、E、C、G 弦，数字是品位。</p></section>`;
}

function transpose(amount) {
  state.transpose = Math.max(-6, Math.min(6, state.transpose + amount));
  renderSong();
}

function mergeSong(song) {
  const index = state.songs.findIndex((entry) => entry.id === song.id);
  if (index < 0) state.songs.unshift(song);
  else state.songs[index] = song;
  if (state.song?.id === song.id) state.song = song;
}

async function toggleFavorite(id) {
  const song = state.songs.find((entry) => entry.id === id);
  if (!song) return;
  try {
    const result = await jsonRequest(`/api/songs/${id}`, "PATCH", {
      favorite: !song.favorite,
    });
    mergeSong(result);
    render();
    toast(result.favorite ? "已加入收藏" : "已取消收藏");
  } catch (error) {
    toast(error.message, true);
  }
}

async function openSong(id) {
  const song = state.songs.find((entry) => entry.id === id);
  if (!song) return;
  $("sidebar").classList.remove("open");
  const changedSong = state.song?.id !== id;
  if (changedSong) {
    audio.pause();
    state.song = song;
    state.score = null;
    state.variant = "melody";
    state.chordMode = "lyrics";
    state.source = "original";
    state.edit = false;
    state.loop = null;
    state.transpose = 0;
    state.selected = null;
  }
  state.view = "song";
  state.search = "";
  $("searchInput").value = "";
  $("mobileSearchInput").value = "";
  render();
  window.scrollTo(0, 0);
  if (song.status === "ready") {
    try {
      const score = await request(`/api/songs/${id}/score`);
      if (state.song?.id !== id) return;
      state.score = score;
      if (changedSong && score.lyrics?.length) state.variant = "chords";
      setupPlayer(changedSong || !audio.getAttribute("src"));
      render();
    } catch (error) {
      toast(error.message, true);
    }
  } else {
    $("player").hidden = true;
  }
}

function switchVariant(variant) {
  if (variant === state.variant) return;
  state.variant = variant;
  state.edit = false;
  state.selected = null;
  state.loop = null;
  if (variant !== "chords") state.transpose = 0;
  if (state.source === "demo") selectAudioSource(false);
  renderSong();
  updatePlayerButtons();
}

function setupPlayer(reset) {
  const song = state.song;
  if (!song || song.status !== "ready") return;
  $("player").hidden = false;
  $("playerTitle").textContent = song.title;
  $("playerSubtitle").textContent = `${song.artist} · ${song.bpm} BPM`;
  const playerCover = $("playerCover");
  playerCover.classList.toggle("has-image", !!song.cover);
  playerCover.style.backgroundImage = song.cover
    ? `url('${asset("cover.jpg")}')`
    : "";
  $("totalTime").textContent = formatTime(song.duration);
  selectAudioSource(reset);
  updatePlayerButtons();
}

function selectAudioSource(reset = false) {
  if (!state.song || state.song.status !== "ready") return;
  const target =
    state.source === "original"
      ? "original.mp3"
      : `${state.variant === "chords" ? "melody" : state.variant}.mp3`;
  const url = asset(target) + `?v=${state.cacheVersion}`;
  if (audio.getAttribute("src") !== url) {
    const position = reset ? 0 : audio.currentTime || 0;
    const playing = !audio.paused;
    audio.src = url;
    audio.addEventListener(
      "loadedmetadata",
      () => {
        audio.currentTime = Math.min(
          position,
          Math.max(0, audio.duration - 0.01),
        );
        audio.playbackRate = Number($("speedSelect").value);
        if (playing) audio.play().catch((error) => toast(error.message, true));
      },
      { once: true },
    );
  } else if (reset) audio.currentTime = 0;
  updatePlayerButtons();
}

function updatePlayerButtons() {
  $("playIcon").textContent = audio.paused ? "▶" : "Ⅱ";
  $("playButton").title = audio.paused ? "播放" : "暂停";
  $("loopButton").classList.toggle("active", !!state.loop);
  $("loopButton").title = state.loop ? "关闭单段循环" : "循环当前小节";
  $("loopCurrent")?.classList.toggle("active", !!state.loop);
  if ($("loopCurrent"))
    $("loopCurrent").textContent = state.loop ? "已开启" : "开启循环";
  document
    .querySelectorAll("[data-source]")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.source === state.source),
    );
}

function activeRange() {
  const time = audio.currentTime || 0;
  if (!state.score) return { start: 0, end: 1 };
  if (lyricsVisible())
    return (
      singalongRanges().findLast((line) => line.start <= time + 0.03) ||
      singalongRanges()[0]
    );
  if (state.variant === "chords") {
    const chord = chordAt(time);
    return { start: chord.start, end: chord.end };
  }
  const bars = state.score[state.variant].bars;
  const bar = bars.findLast((entry) => entry.start <= time + 0.03) || bars[0];
  return { start: bar.start, end: bar.start + bar.duration };
}

function selectRange(start, end) {
  state.selected = { start, end };
  if (state.loop) state.loop = { start, end };
  if (Number.isFinite(audio.duration))
    audio.currentTime = Math.min(start, Math.max(0, audio.duration - 0.02));
  updateHighlight(false);
}

function stepScore(direction) {
  if (!state.score) return;
  const ranges = lyricsVisible()
    ? singalongRanges()
    : state.variant === "chords"
      ? state.score.chords
      : state.score[state.variant].bars.map((bar) => ({
          start: bar.start,
          end: bar.start + bar.duration,
        }));
  const current = ranges.findLastIndex(
    (range) => range.start <= audio.currentTime + 0.03,
  );
  const next =
    ranges[Math.max(0, Math.min(ranges.length - 1, current + direction))];
  if (next) {
    selectRange(next.start, next.end);
    updateHighlight(true);
  }
}

function toggleLoop() {
  state.loop = state.loop ? null : state.selected || activeRange();
  if (state.loop) {
    audio.currentTime = state.loop.start;
    toast(
      `循环 ${formatTime(state.loop.start)} – ${formatTime(state.loop.end)}`,
    );
  }
  updatePlayerButtons();
  updateHighlight(false);
}

function updateHighlight(scroll) {
  if (!state.score || state.view !== "song" || state.song.status !== "ready")
    return;
  const current = audio.currentTime || 0;
  const chords = state.score.chords;
  const chordIndex = Math.max(
    0,
    chords.findLastIndex((chord) => chord.start <= current + 0.03),
  );
  const chord = chords[chordIndex];
  if (chord && state.activeChord !== chordIndex) {
    state.activeChord = chordIndex;
    const name =
      state.variant === "chords" ? displayChord(chord.chord) : chord.chord;
    document
      .querySelectorAll("[data-jump-chord]")
      .forEach((button) =>
        button.classList.toggle("current", button.dataset.jumpChord === name),
      );
  }
  const items = [...document.querySelectorAll("#scoreMain [data-start]")];
  const active = items.findLastIndex(
    (item) =>
      Number(item.dataset.start) <= current + 0.03 &&
      (!lyricsMode() || current < Number(item.dataset.end)),
  );
  const activeIndex = lyricsMode() ? active : Math.max(0, active);
  if (state.activeBar !== activeIndex) {
    state.activeBar = activeIndex;
    if ($("rightHandMode")) {
      const item = items[activeIndex];
      const kind = item?.dataset.kind;
      $("rightHandMode").textContent = !item ? "右手提示" : kind ? `${SECTION_NAMES[kind]}${item.querySelector(".section-tab") ? " · 拨弦" : ""}` : "弹唱 · 扫弦";
    }
    items.forEach((item, index) => {
      item.classList.toggle("active", index === activeIndex);
      if (lyricsMode())
        item.setAttribute("aria-current", String(index === activeIndex));
    });
    if ($("sideBar"))
      $("sideBar").textContent =
        activeIndex < 0
          ? "—"
          : SECTION_NAMES[items[activeIndex]?.dataset.kind] || activeIndex + 1;
    if (scroll && items[activeIndex]) {
      const box = items[activeIndex].getBoundingClientRect();
      const top = document
        .querySelector(".topbar")
        .getBoundingClientRect().bottom;
      const bottom = $("player").hidden
        ? window.innerHeight
        : $("player").getBoundingClientRect().top;
      if (box.bottom > bottom - 8 || box.top < top + 8)
        items[activeIndex].scrollIntoView({
          block: "center",
          behavior: "smooth",
        });
    }
  }
  items.forEach((item) =>
    item.classList.toggle(
      "looped",
      !!state.loop &&
        Math.abs(Number(item.dataset.start) - state.loop.start) < 0.06,
    ),
  );
  document
    .querySelectorAll("[data-play-chord-start].current")
    .forEach((chord) => chord.classList.remove("current"));
  items[activeIndex]?.querySelectorAll("[data-play-chord-start]").forEach((chord) => {
    if (
      current + 0.03 >= Number(chord.dataset.playChordStart) &&
      current + 0.03 < Number(chord.dataset.playChordEnd)
    )
      chord.classList.add("current");
  });
  document
    .querySelectorAll(".fret-note.playing")
    .forEach((note) => note.classList.remove("playing"));
  items[activeIndex]?.querySelectorAll("[data-note-start]").forEach((note) => {
    note.classList.toggle(
      "playing",
      !audio.paused &&
        current >= Number(note.dataset.noteStart) - 0.04 &&
        current < Number(note.dataset.noteEnd),
    );
  });
}

function openChordEditor(index) {
  const chord = state.score.chords[index];
  state.editTarget = { variant: "chords", index };
  $("editTitle").textContent = "修改和弦";
  $("editFields").innerHTML =
    `<label>${formatTime(chord.start)} – ${formatTime(chord.end)}<select id="chordInput">${Object.keys(
      state.score.shapes,
    )
      .map(
        (name) =>
          `<option ${name === chord.chord ? "selected" : ""}>${name}</option>`,
      )
      .join("")}</select></label>`;
  $("editDialog").showModal();
}

function openLyricsEditor() {
  $("libraryStatus").textContent = "可直接匹配歌词库里同名的 LRC 文件";
  $("libraryMatches").replaceChildren();
  $("libraryMatches").hidden = true;
  $("lyricsFile").value = "";
  $("lyricsText").value = state.score.lyricsText || "";
  $("lyricsDialog").showModal();
}

function openNoteEditor(data) {
  state.editTarget = {
    variant: state.variant,
    bar: Number(data.bar),
    beat: Number(data.beat),
    note: Number(data.note),
  };
  $("editTitle").textContent = "修改品位";
  $("editFields").innerHTML =
    `<label>第 ${data.bar} 小节 · 音符 ${Number(data.beat) + 1}<input id="fretInput" type="number" min="0" max="${state.variant === "melody" ? 5 : 15}" value="${data.fret}" required></label><p class="form-hint">保存后将重新生成可试听音频和打印谱。</p>`;
  $("editDialog").showModal();
  $("fretInput").select();
}

function openUpload() {
  state.file = null;
  $("uploadForm").reset();
  $("fileLabel").textContent = "点击选择或拖入歌曲";
  $("fileHint").textContent = "MP3 · 最大 100 MB";
  $("uploadDialog").showModal();
}

function chooseFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".mp3")) {
    toast("请选择 MP3 文件", true);
    return;
  }
  if (file.size > 100 * 1024 * 1024) {
    toast("请选择 100 MB 以内的文件", true);
    return;
  }
  state.file = file;
  $("fileLabel").textContent = file.name;
  $("fileHint").textContent =
    `${(file.size / 1024 / 1024).toFixed(1)} MB · 已选择`;
  $("titleInput").value = file.name.replace(/\.mp3$/i, "");
}

async function pollSongs() {
  if (state.pollBusy) return;
  state.pollBusy = true;
  try {
    const previousSong = state.song;
    const songs = await request("/api/songs");
    const changed = JSON.stringify(songs) !== JSON.stringify(state.songs);
    state.songs = songs;
    if (state.song)
      state.song =
        songs.find((song) => song.id === state.song.id) || state.song;
    if (
      state.view === "song" &&
      state.song?.status === "ready" &&
      previousSong?.status !== "ready"
    ) {
      const id = state.song.id;
      const score = await request(`/api/songs/${id}/score`);
      if (state.song?.id !== id) return;
      state.score = score;
      if (score.lyrics?.length) state.variant = "chords";
      setupPlayer(true);
      render();
      toast("乐谱已生成，可以开始练习");
    } else if (
      state.view === "song" &&
      state.song?.status === "ready" &&
      state.song.lyricsStatus === "ready" &&
      previousSong?.lyricsStatus !== "ready"
    ) {
      const id = state.song.id;
      const score = await request(`/api/songs/${id}/score`);
      if (state.song?.id !== id) return;
      state.score = score;
      renderSong();
      toast("歌词识别完成，可在弹唱谱中校对");
    } else if (
      state.view === "song" &&
      lyricsMode() &&
      (state.song?.lyricsStatus !== previousSong?.lyricsStatus ||
        state.song?.lyricsProgress !== previousSong?.lyricsProgress)
    ) {
      renderSong();
    } else if (
      changed &&
      (state.view !== "song" || state.song?.status !== "ready")
    )
      render();
    else if (changed) renderSidebar();
  } catch (error) {
    console.warn(error.message);
  } finally {
    state.pollBusy = false;
  }
}

async function persistPractice() {
  if (!state.playingSince || !state.playingSongId) return;
  const seconds = Math.round((performance.now() - state.playingSince) / 1000);
  const id = state.playingSongId;
  state.playingSince = null;
  state.playingSongId = null;
  if (seconds > 0) {
    try {
      mergeSong(
        await jsonRequest(`/api/songs/${id}/practice`, "POST", { seconds }),
      );
    } catch (error) {
      console.warn(error.message);
    }
  }
}

function bindEvents() {
  document
    .querySelectorAll("[data-view]")
    .forEach((button) =>
      button.addEventListener("click", () => showView(button.dataset.view)),
    );
  ["importSide", "quickImport", "topImport"].forEach((id) =>
    $(id).addEventListener("click", openUpload),
  );
  $("brand").addEventListener("click", (event) => {
    event.preventDefault();
    showView("library");
  });
  $("mobileMenu").addEventListener("click", () =>
    $("sidebar").classList.toggle("open"),
  );
  $("searchInput").addEventListener("input", () => {
    state.search = $("searchInput").value;
    state.view = "library";
    render();
  });
  $("mobileSearchInput").addEventListener("input", () => {
    state.search = $("mobileSearchInput").value;
    state.view = "library";
    $("searchInput").value = state.search;
    render();
  });
  document
    .querySelectorAll("[data-close]")
    .forEach((button) =>
      button.addEventListener("click", () => $(button.dataset.close).close()),
    );
  $("fileInput").addEventListener("change", () =>
    chooseFile($("fileInput").files[0]),
  );
  $("matchLibrary").addEventListener("click", async () => {
    const button = $("matchLibrary");
    const results = $("libraryMatches");
    const status = $("libraryStatus");
    const song = state.song;
    button.disabled = true;
    results.replaceChildren();
    status.textContent = "正在匹配…";
    try {
      const entries = await request(`/api/songs/${song.id}/lyrics-library`);
      if (state.song?.id !== song.id || !$("lyricsDialog").open) return;
      status.textContent = entries.length ? "选择同一版本预览，保存后生效" : "未匹配到歌词。请将同名 LRC 放入歌词库目录或直接导入文件。";
      results.hidden = !entries.length;
      for (const entry of entries) {
        const choice = document.createElement("button");
        choice.type = "button";
        choice.className = "button small secondary";
        choice.textContent = `${entry.name} · ${entry.count} 行 · ${entry.timed ? "逐字" : "逐行"}`;
        choice.onclick = () => {
          $("lyricsText").value = entry.text;
          status.textContent = `已选择 ${entry.name}，请核对后保存`;
        };
        results.append(choice);
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $("lyricsFile").addEventListener("change", async () => {
    const file = $("lyricsFile").files[0];
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
        : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
      $("lyricsText").value = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      toast("无法读取歌词文件，请将文件保存为 UTF-8 或带 BOM 的 UTF-16 后重试", true);
    }
  });
  $("lyricsForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("saveLyrics").disabled = true;
    try {
      state.score = await jsonRequest(
        `/api/songs/${state.song.id}/lyrics`,
        "POST",
        { text: $("lyricsText").value },
      );
      state.chordMode = "lyrics";
      state.song.lyricsStatus = state.score.lyrics?.length ? "ready" : "empty";
      state.song.lyricsStage = null;
      state.song.lyricsError = null;
      state.edit = false;
      state.loop = null;
      state.selected = null;
      $("lyricsDialog").close();
      renderSong();
      toast("歌词已保存");
    } catch (error) {
      toast(error.message, true);
    } finally {
      $("saveLyrics").disabled = false;
    }
  });
  ["dragenter", "dragover"].forEach((name) =>
    $("dropZone").addEventListener(name, (event) => {
      event.preventDefault();
      $("dropZone").classList.add("dragging");
    }),
  );
  ["dragleave", "drop"].forEach((name) =>
    $("dropZone").addEventListener(name, (event) => {
      event.preventDefault();
      $("dropZone").classList.remove("dragging");
    }),
  );
  $("dropZone").addEventListener("drop", (event) =>
    chooseFile(event.dataTransfer.files[0]),
  );
  $("uploadForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.file) return toast("请先选择一首 MP3 歌曲", true);
    $("uploadSubmit").disabled = true;
    $("uploadSubmit").textContent = "正在导入…";
    try {
      const query = new URLSearchParams({
        filename: state.file.name,
        title: $("titleInput").value,
        artist: $("artistInput").value,
        bpm: $("bpmInput").value,
      });
      const song = await request(`/api/songs?${query}`, {
        method: "POST",
        headers: { "Content-Type": "audio/mpeg" },
        body: state.file,
      });
      mergeSong(song);
      $("uploadDialog").close();
      await openSong(song.id);
      toast("歌曲已导入，开始自动转谱");
    } catch (error) {
      toast(error.message, true);
    } finally {
      $("uploadSubmit").disabled = false;
      $("uploadSubmit").textContent = "开始转谱";
    }
  });
  $("editForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    $("saveEdit").disabled = true;
    $("saveEdit").textContent = "正在保存…";
    try {
      const target = { ...state.editTarget };
      if (target.variant === "chords") target.chord = $("chordInput").value;
      else target.fret = Number($("fretInput").value);
      if (!audio.paused) audio.pause();
      state.score = await jsonRequest(
        `/api/songs/${state.song.id}/edit`,
        "POST",
        target,
      );
      state.cacheVersion++;
      if (state.source === "demo") selectAudioSource(false);
      $("editDialog").close();
      renderSong();
      toast("乐谱修改已保存");
    } catch (error) {
      toast(error.message, true);
    } finally {
      $("saveEdit").disabled = false;
      $("saveEdit").textContent = "保存修改";
    }
  });
  $("playButton").addEventListener("click", () =>
    audio.paused
      ? audio.play().catch((error) => toast(error.message, true))
      : audio.pause(),
  );
  $("previousBar").addEventListener("click", () => stepScore(-1));
  $("nextBar").addEventListener("click", () => stepScore(1));
  $("loopButton").addEventListener("click", toggleLoop);
  $("speedSelect").addEventListener("change", () => {
    audio.playbackRate = Number($("speedSelect").value);
    if ($("sideSpeed")) $("sideSpeed").textContent = `${audio.playbackRate}×`;
  });
  document.querySelectorAll("[data-source]").forEach((button) =>
    button.addEventListener("click", () => {
      state.source = button.dataset.source;
      selectAudioSource(false);
    }),
  );
  $("seek").addEventListener("input", () => {
    if (Number.isFinite(audio.duration))
      audio.currentTime = (Number($("seek").value) / 100) * audio.duration;
  });
  audio.addEventListener("loadedmetadata", () => {
    $("totalTime").textContent = formatTime(audio.duration);
  });
  audio.addEventListener("timeupdate", () => {
    if (
      state.loop &&
      audio.currentTime >= state.loop.end - 0.035 &&
      !audio.paused
    )
      audio.currentTime = state.loop.start;
    $("currentTime").textContent = formatTime(audio.currentTime);
    $("seek").value = Number.isFinite(audio.duration)
      ? (audio.currentTime / audio.duration) * 100
      : 0;
    updateHighlight(!audio.paused);
  });
  audio.addEventListener("play", () => {
    state.playingSince = performance.now();
    state.playingSongId = state.song?.id;
    updatePlayerButtons();
  });
  audio.addEventListener("pause", () => {
    persistPractice();
    updatePlayerButtons();
    updateHighlight(false);
  });
  audio.addEventListener("ended", () => {
    persistPractice();
    updatePlayerButtons();
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.code === "Space" &&
      !["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(
        document.activeElement.tagName,
      ) &&
      !document.querySelector("dialog[open]") &&
      !$("player").hidden
    ) {
      event.preventDefault();
      $("playButton").click();
    }
  });
  document.addEventListener("click", (event) => {
    if (
      !$("exportMenu")?.hidden &&
      !event.target.closest(".export-wrap") &&
      $("exportMenu")
    )
      $("exportMenu").hidden = true;
  });
}

async function init() {
  bindEvents();
  try {
    state.songs = await request("/api/songs");
    const ready = state.songs.find((song) => song.status === "ready");
    if (ready) await openSong(ready.id);
    else render();
  } catch (error) {
    $("content").innerHTML =
      `<div class="empty"><h2>无法连接本地服务</h2><p>${escapeHTML(error.message)}</p></div>`;
  }
  setInterval(pollSongs, 2200);
}

init();
