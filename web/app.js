const $ = (id) => document.getElementById(id);
const audio = $("audio");
function syncSidebarToggle() {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  const button = $("sidebarToggle");
  button.title = collapsed ? "展开菜单" : "收起菜单";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-expanded", String(!collapsed));
}
$("sidebarToggle").onclick = () => {
  const collapsed = document.documentElement.classList.toggle("sidebar-collapsed");
  try { localStorage.setItem("xianpu.sidebar", collapsed ? "collapsed" : "expanded"); } catch {}
  syncSidebarToggle();
};
syncSidebarToggle();

const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const palettes = document.querySelectorAll("#themeMenu [data-palette]");
function syncTheme() {
  const selected = document.documentElement.dataset.theme || "system";
  const toggle = $("themeToggle");
  for (const option of palettes) {
    const active = option.dataset.palette === selected;
    option.setAttribute("aria-pressed", String(active));
    if (active) toggle.title = "切换主题，当前为" + option.textContent;
  }
  toggle.setAttribute("aria-label", toggle.title);
  toggle.classList.toggle("dark", getComputedStyle(document.documentElement).colorScheme === "dark");
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.body).backgroundColor;
}
for (const option of palettes) {
  option.onclick = () => {
    const theme = option.dataset.palette;
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("xianpu.theme", theme); } catch {}
    syncTheme();
    $("themeMenu").hidePopover();
    $("themeToggle").focus();
  };
}
systemTheme.addEventListener("change", syncTheme);
syncTheme();

const state = {
  songs: [],
  song: null,
  score: null,
  view: "library",
  variant: "chords",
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
  [91, "导出乐谱与 MIDI"],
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
      const x = `calc(var(--string-inset, 13px) + (100% - 2 * var(--string-inset, 13px)) * ${index} / 3)`;
      const fret = shape[index];
      return `<span class="wire" style="left:${x}"></span><span class="str" style="left:${x}">${"GCEA"[index]}</span>${fret === 0 ? `<span class="open" style="left:${x}"></span>` : `<span class="dot" style="left:${x};top:${19 + (fret - base - 0.5) * 11.2}px"></span>`}`;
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
          `<button class="recent ${state.song?.id === song.id ? "active" : ""}" data-song="${song.id}" title="${escapeHTML(song.title)}" aria-label="${escapeHTML(song.title)}">${cover(song)}<span class="recent-text"><strong>${escapeHTML(song.title)}</strong><small>${song.status === "ready" ? escapeHTML(song.artist) : escapeHTML(song.stage)}</small></span>${song.status === "processing" || song.status === "queued" ? `<span class="view-label">${song.progress}%</span>` : ""}</button>`,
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
  $("practiceTools").replaceChildren();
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
    <div class="song-title"><h1><button id="editSongInfo" title="修改歌曲名称和作者">${escapeHTML(song.title)} <small>✎</small></button></h1><p class="artist">${escapeHTML(song.artist)}</p>
      <div class="metadata">${ready ? `<span class="chip">尤克里里 · 高 G</span><span class="chip">${escapeHTML(song.key)} 调</span><span class="chip">${song.bpm} BPM</span>${meterPicker()}<span>${formatTime(song.duration)}</span>` : `<span class="chip">${escapeHTML(song.stage)}</span>`}</div>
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
        `<button class="tab ${id === state.variant ? "active" : ""}" data-variant="${id}">${id === "fingerstyle" && lyricsVisible() ? handBadge("A") : ""}${name}</button>`,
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
      <aside class="side-stack">${lyrics ? handGuides(singalongRanges()) : ""}${chordPanel()}${tuningPanel()}</aside>
    </div>`;
}

function renderSong() {
  const song = state.song;
  $("practiceTools").innerHTML = song?.status === "ready" && state.score ? practicePanel() : "";
  if (!song) return renderLibrary();
  $("content").innerHTML =
    songHeader(song) +
    (song.status !== "ready"
      ? renderProgress(song)
      : state.score
        ? scoreWorkspace()
        : '<div class="progress-panel"><p>正在加载乐谱…</p></div>');
  $("editSongInfo").onclick = () => {
    $("infoTitle").value = song.title;
    $("infoArtist").value = song.artist || "";
    $("infoDialog").showModal();
  };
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
  $("handMeter")?.addEventListener("change", event => {
    localStorage.setItem("meter:" + song.id, event.target.value);
    renderSong();
  });
  bindHandSelectors();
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
    <div class="section-heading"><strong>${section.tab ? handBadge("A") : ""}${title}${section.tab ? " · 拨弦" : ""}</strong>${section.tab ? "<span>按音符位置拨弦，同列一起拨</span>" : ""}</div>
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

function handBadge(mode) {
  return mode ? `<span class="hand-badge" aria-label="${mode === "A" ? "A 拨弦" : "B 扫弦"}">${mode}</span>` : "";
}

function bindHandSelectors() {
  document.querySelectorAll(".hand-tip button").forEach(button => {
    button.onclick = () => {
      if (button.dataset.open) {
        delete button.dataset.open;
        button.blur();
      } else button.dataset.open = "true";
    };
    button.onblur = () => delete button.dataset.open;
    button.onkeydown = event => {
      if (event.key === "Escape") button.blur();
    };
  });
  document.querySelectorAll("[data-hand-mode]").forEach(select => {
    select.onchange = () => {
      const key = handKey(select.dataset.handMode === "B" ? "rhythm" : "pluck-pattern");
      if (select.value) localStorage.setItem(key, select.value);
      else localStorage.removeItem(key);
      const stack = select.closest(".side-stack");
      const offset = stack?.scrollTop || 0;
      const mode = $("rightHandMode").textContent;
      select.closest(".hand-panel").outerHTML = handGuides(singalongRanges());
      $("rightHandMode").textContent = mode;
      if (stack) stack.scrollTop = offset;
          bindHandSelectors();
    };
  });
}

// Groups are counts of denominator units. The analysis tempo is in quarter notes.
const handMeters = {
  "2/4": [1,1], "3/4": [1,1,1], "4/4": [1,1,1,1],
  "2/2": [1,1], "3/8": [1,1,1],
  "6/8": [3,3], "9/8": [3,3,3], "12/8": [3,3,3,3],
  "5/4": [3,2], "5/8": [3,2], "7/8": [2,2,3],
};

function handMeter() {
  const saved = localStorage.getItem("meter:" + state.song.id);
  const signature = Object.hasOwn(handMeters, saved) ? saved : "4/4";
  const groups = handMeters[signature];
  const [count, unit] = signature.split("/").map(Number);
  const step = 240 / (state.song.bpm * unit);
  const family = count >= 6 && count % 3 === 0 ? "复拍子" : count === 5 || count === 7 ? "混合拍子" : "简单拍子";
  return { signature, groups, count, step, family, duration: count * step };
}

function meterPicker() {
  const { signature } = handMeter();
  return `<select class="chip" id="handMeter" aria-label="练习拍号" title="手动选择练习拍号，默认 4/4，仅用于右手指法">
    ${Object.keys(handMeters).map(m => `<option ${m === signature ? "selected" : ""} value="${m}">${m}${m === "4/4" ? "（默认）" : ""}</option>`).join("")}
  </select>`;
}

function handKey(mode) {
  const base = "hand-style:" + state.song.id + ":" + mode;
  return handMeter().signature === "4/4" ? base : base + ":" + handMeter().signature;
}

const handStyles = {
  A: [
    ["pima", "四指分弦", "p 拇指 · i 食指 · m 中指 · a 无名指，各负责一弦。"],
    ["ppim", "三指分弦", "拇指负责 G、C 弦，食指拨 E 弦，中指拨 A 弦。"],
    ["pipi", "拇指与食指分弦", "拇指拨 G、E 弦，食指拨 C、A 弦。"],
    ["pppp", "拇指单拨", "用拇指逐个拨响单音。"],
    ["iiii", "食指单拨", "食指轻勾琴弦，指尖向掌心收回。"],
    ["mmmm", "中指单拨", "中指末节放松，拨弦后回到弦上方。"],
    ["ppii", "拇食双指分区", "拇指负责 G、C 弦，食指负责 E、A 弦。"],
    ["piii", "拇指配食指", "拇指负责 G 弦，其余三弦用食指。"],
    ["pppi", "拇指托低声部", "拇指兼顾 G、C、E 三弦，食指专拨 A 弦。"],
    ["pimm", "三指 · 中指兼两弦", "G 弦用拇指，C 弦用食指，E、A 弦由中指兼顾。"],
    ["piim", "三指 · 食指兼两弦", "拇指负责 G 弦，食指兼顾 C、E 弦，中指负责 A 弦。"],

  ],
};

// Common right-hand practice drills. Each pair represents a full hand cycle.
const sweepPatterns = [
  ["island", "海岛扫弦", "D-DU-UDU"],
  ["alternate", "连续上下扫", "DUDUDUDU"],
  ["basic", "基础交替", "D-DUD-DU"],
  ["quarter", "四拍下扫", "D-D-D-D-"],
];

function practiceStaff(right) {
  const lines = ["一弦","二弦","三弦","四弦"].map((name,i) =>
    `<path d="M8 ${30+i*17}H${right}"/><text x="${right+6}" y="${35+i*17}">${name}</text>`).join("");
  return `<g class="hand-staff">${lines}<path d="M8 30V81" stroke-width="4"/><path d="M14 30V81 M${right} 30V81"/></g>`;
}

function sweepStaff(first, cells, regular, groups) {
  const step = 320 / cells.length;
  const boundaries = new Set([0]);
  for (const n of groups) boundaries.add([...boundaries].at(-1) + n);
  const symbols = [...cells].map((motion,i) => {
    const pos = 19 + step * (i+.5);
    const start = regular ? i%2 === 0 : boundaries.has(i);
    const end = regular ? i%2 === 1 : boundaries.has(i+1);
    const tick = regular ? (i%2 ? "&amp;" : first+i/2) : i+1;
    const action = motion === "D" ? "下" : motion === "U" ? "上" : "空";
    // String 4 is at the bottom. A downstroke travels from string 4 to 1.
    const path = motion === "D" ? "M0 91V19 M-4 29L0 19L4 29Z" : "M0 19V91 M-4 81L0 91L4 81Z";
    return `<g transform="translate(${pos},0)">
      <text y="13" opacity="${start ? 1 : .6}">${tick}</text>
      ${motion === "-" ? "" : `<path d="${path}" stroke-width="1.8"/>`}
      <path d="M0 98V108${end ? "" : "h"+step}" stroke-width="1.5"/>
      <text y="126">${action}</text></g>`;
  }).join("");
  return `<svg viewBox="0 0 384 134" role="img" aria-label="扫弦练习 · ${first} 起，按下、上、空读图">
    ${practiceStaff(346)}<g text-anchor="middle">${symbols}</g></svg>`;
}

function sweepGuide() {
  const {signature, groups, count} = handMeter();
  const compound = count >= 6 && count % 3 === 0;
  const regular = signature === "4/4" || signature === "2/2";
  const chords = (state.score.chords || []).filter(c => c.end > c.start);
  const long = chords.length && chords.filter(c => c.end - c.start >= handMeter().duration * .95).length >= chords.length / 2;
  const options = regular ? sweepPatterns : [
    ["alternate", "连续上下扫", "DU".repeat(Math.ceil(count/2)).slice(0,count)],
    ["quarter", "分组下扫", groups.map(size => "D".padEnd(size,"-")).join("")],
  ];
  const fast = state.song.bpm >= 120;
  const auto = regular ? (fast && !long ? "basic" : "island") : compound ? "quarter" : "alternate";
  const saved = localStorage.getItem(handKey("rhythm"));
  const manual = options.find(([id]) => id === saved);
  const recommended = options.find(([id]) => id === auto);
  const [id, name, pattern] = manual || recommended;
  const menu = `<span class="hand-choice" title="${name}"><span aria-hidden="true">${manual ? "" : "推荐·"}${name}</span>
    <select data-hand-mode="B" aria-label="扫弦节奏型">
    <option value="">自动推荐 · ${recommended[1]}</option>
    ${options.map(([key,title])=>`<option value="${key}" ${manual && key === id ? "selected" : ""}>${title}</option>`).join("")}
    </select></span>`;
  const line = first => sweepStaff(first, pattern, regular, groups);
  return `<div class="hand-help"><div class="hand-heading"><strong>${handBadge("B")}扫弦节奏</strong>${menu}
    <span class="hand-tip"><button type="button" aria-label="扫弦节奏说明" aria-describedby="tip-B">?</button>
    <span role="tooltip" id="tip-B">手腕持续摆动，标「空」时不触弦。换和弦时延续当前拍位。${regular ? "两行共八拍，每拍分成两格。" : "每格对应拍号分母的一个单位。"}</span></span></div>
    <div class="hand-caption">${regular ? "八拍练习" : signature + " 练习"} · ↑ 下扫　↓ 上扫　空 不触弦</div>
    <div class="hand-scroll">${line(1)}${regular ? line(5) : ""}</div>
  </div>`;
}

function handSettings(mode, events) {
  const pluck = mode === "A";
  const {signature, count, groups} = handMeter();
  const usable = handStyles[mode].filter(([code]) => !pluck || events.every(event =>
    new Set(event.notes.map(note => code[4 - note.string])).size === event.notes.length));
  const strings = pluck && new Set(events.flatMap(e => e.notes.map(n => n.string)));
  const compound = count >= 6 && count % 3 === 0;

  const preferred = strings.size === 1 ? ["pppp", "iiii"] : compound ? ["ppim", "piim", "pima"]
      : groups.length === 3 ? ["pimm", "ppim", "pima"] : ["pima", "ppim"];
  const recommendations = preferred.map(id => usable.find(([code]) => code === id)).filter(Boolean);
  const automatic = recommendations[0] || usable[0];
  const [code, , help] = automatic;
  return {code, help};
}

// Only beam adjacent notated events within the same metrical group.
function handRhythm(events, x, groupAt) {
  const rests = {1:"𝄻",2:"𝄼",4:"𝄽",8:"𝄾",16:"𝄿",32:"𝅀",64:"𝅁"};
  const depth = e => e?.notes.length ? Math.max(0, Math.log2(e.value / 4)) : 0;
  const linked = (a,b) => a && b && groupAt(a.start) === groupAt(b.start)
    && Math.abs(a.start + a.duration - b.start) < 0.002;
  return events.map((e,i) => {
    const pos = x(e.start);
    if (!e.notes.length) return `<text class="hand-rest" x="${pos}" y="113" text-anchor="middle">${rests[e.value] || "休"}</text>`;
    if (e.value === 1) return "";
    const next = events[i+1], prev = events[i-1];
    let ink = `<path d="M${pos} 95V${e.value === 2 ? 106 : 118}" stroke-width="1.5"/>`;
    for (let level = 1; level <= depth(e); level++) {
      const right = linked(e,next) && depth(next) >= level;
      const left = linked(prev,e) && depth(prev) >= level;
      const h = 118 - (level-1)*6;
      if (right) ink += `<path d="M${pos} ${h}H${x(next.start)}" stroke-width="4"/>`;
      else if (!left) ink += `<path d="M${pos} ${h}q10 -4 9 -10" fill="none" stroke-width="2"/>`;
    }
    return ink;
  }).join("");
}

function handDiagram(mode, example) {
  const pluck = mode === "A";
  const label = "拨弦组合";
  const { start, duration, events } = example;
  const {code, help} = handSettings(mode, events);
  const menu = example.menu;
  const meter = handMeter();
  const width = Math.max(374, 62 + 43 * meter.count, 62 + events.length * 29);
  const right = width - 48;
  const x = time => 33 + (right - 38) * (time - start) / duration;
  const y = string => 30 + 17 * (string - 1);
  const staff = practiceStaff(right);
  const offsets = [0];
  for (const size of meter.groups.slice(0,-1)) offsets.push(offsets.at(-1) + size);
  const groupAt = time => offsets.findLastIndex(offset => time >= start + offset * meter.step - .001);
  const beats = Array.from({length: meter.count}, (_, i) => {
    const major = offsets.includes(i);
    const pos = x(start + i * meter.step);
    return `<path d="M${pos} 21V86" opacity="${major ? .24 : .1}" stroke-dasharray="2 4"/>
      <text x="${pos}" y="15" text-anchor="middle" opacity="${major ? 1 : .55}">${i+1}</text>`;
  }).join("");
  const marks = events.map(event => {
    const pos = x(event.start);
    const played = event.notes.filter(note => !note.tie);
    const stem = played.length && event.value !== 1
      ? `<path d="M0 ${Math.min(...played.map(n=>y(n.string)))+4}V96" stroke-width="1.5"/>` : "";
    return `<g transform="translate(${pos},0)">${stem}${event.notes.map(note =>
      `<g transform="translate(0,${y(note.string)})"><title>${note.tie ? "延音" : code[4-note.string]}</title>
        <path d="${note.tie ? "M-7 -4Q0 -14 7 -4" : "M-4 -4L4 4M-4 4L4 -4"}" stroke-width="2" fill="none"/></g>`).join("")}</g>`;
  }).join("");
  return `<div class="hand-help"><div class="hand-heading"><strong>${handBadge(mode)}${label}</strong>${menu}
    <span class="hand-tip"><button type="button" aria-label="${label}说明" aria-describedby="tip-${mode}">?</button>
    <span role="tooltip" id="tip-${mode}">${pluck ? "× 拨弦，同列齐拨 · ⌒ 延音不重拨" : "● 和弦起音 · 箭头为练习建议，空白处动作未知"}<br>${help}</span></span></div>
    <div class="hand-caption">${example.source || "弹唱谱"} · ${formatChordTime(start)} – ${formatChordTime(Math.min(start + duration, state.song.duration))}</div>
    <div class="hand-scroll"><svg viewBox="0 0 ${width} ${pluck ? 131 : 108}" role="img" aria-label="${label} · ${meter.signature} 练习分组">
      ${staff}
      ${beats}${marks}${pluck ? handRhythm(example.rhythm, x, groupAt) : ""}
    </svg></div>
  </div>`;
}

// Select complete existing phrases without inserting attacks or changing their timing.
function pluckGuide(rows) {
  const {duration} = handMeter();
  if (!(duration > 0 && Number.isFinite(duration))) return "";
  const examples = new Map();
  const sections = rows.filter(row => row.tab).map(row => [row.tab.bars, "器乐段"]);
  const sources = [...sections, [state.score.fingerstyle?.bars || [], "指弹谱"]];
  for (const [bars, source] of sources) {
    if (!bars.length) continue;
    const origin = bars[0].start;
    const windows = new Map();
    for (const bar of bars) for (const beat of bar.beats) {
      const index = Math.floor((beat.start - origin + .0001) / duration);
      if (!windows.has(index)) windows.set(index, {start:origin + index * duration, duration, rhythm:[], source:source + " · 第" + bar.index + "小节"});
      windows.get(index).rhythm.push(beat);
    }
    for (const example of windows.values()) {
      const events = example.rhythm.filter(e => e.notes.some(n => !n.tie));
      if (!events.length) continue;
      const singles = events.map(e => e.notes.filter(n => !n.tie));
      const strings = singles.map(notes => notes[0].string);
      const span = new Set(strings).size;
      const together = singles.filter(notes => notes.length > 1).length;
      const delta = strings.slice(1).map((n,i)=>Math.sign(n-strings[i])).filter(Boolean);
      let type = "单弦练习";
      if (together) type = together === events.length ? "多弦齐拨" : "齐拨与单拨";
      else if (span === 2) type = strings.every((v,i)=>!i || v!==strings[i-1]) ? "双弦交替" : "双弦分拨";
      else if (span > 2) type = delta.every(n=>n<0) ? "正向分解" : delta.every(n=>n>0) ? "反向分解" : "往返分解";
      const score = Math.abs(events.length - 8) + (events.length < 4 ? 10 : 0);
      if (!examples.has(type) || score < examples.get(type).score)
        examples.set(type, {...example, score, events:example.rhythm.filter(e=>e.notes.length)});
    }
  }
  if (!examples.size) return "";
  const list = [...examples].sort((a,b)=>a[1].score-b[1].score);
  const saved = localStorage.getItem(handKey("pluck-pattern"));
  const [name, example] = list.find(([key])=>key === saved) || list[0];
  const manual = examples.has(saved);
  const menu = `<span class="hand-choice"><span aria-hidden="true">${manual ? "" : "推荐·"}${name}</span>
    <select data-hand-mode="A" aria-label="拨弦组合"><option value="">自动推荐 · ${list[0][0]}</option>
    ${list.map(([key])=>`<option value="${key}" ${saved === key ? "selected" : ""}>${key}</option>`).join("")}</select></span>`;
  return handDiagram("A", {...example, menu});
}

function handGuides(rows) {
  const guides = [pluckGuide(rows)];
  guides.push(sweepGuide());
  const {signature, groups, family} = handMeter();
  return guides.length ? `<section class="side-card hand-panel"><h3>右手练习<span id="rightHandMode">右手提示</span></h3><div class="meter-summary">${signature} · ${family} · ${groups.join("+")}</div>${guides.join("")}</section>` : "";
}

function lyricsGrid() {
  const rows = singalongRanges();
  return `<div class="lyrics-list">${rows
    .map((line) => {
      if (line.kind in SECTION_NAMES) return instrumentalRow(line);
      const parts = line.parts || [{ text: line.text, chords: [] }];
      return `<div class="lyric-row" role="button" tabindex="0" data-start="${line.start}" data-end="${line.end}">
        ${line.sweep ? handBadge("B") : ""}<div class="lyric-phrase">${parts.map((part) => `<span class="lyric-part"><span class="lyric-chords">${part.chords.map((change) => `<b data-play-chord-start="${change.start}" data-play-chord-end="${change.end}" title="${formatChordTime(change.start)}">${displayChord(change.chord)}${change.attack ? '<span class="sweep-arrow" aria-label="和弦起音">●</span>' : ''}</b>`).join("")}</span><span class="lyric-words">${escapeHTML(part.text)}</span></span>`).join("")}</div>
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
  return `<section class="practice-strip" aria-label="练习控制">
    <strong>练习控制</strong>
    <div class="stepper"><button id="sidePrevious" aria-label="上一${label}">‹</button><span id="sideBar" title="当前${label}">1</span><button id="sideNext" aria-label="下一${label}">›</button></div>
    <strong id="sideSpeed" title="播放速度">${Number(audio.playbackRate || 1)}×</strong>
    <button class="button small secondary ${state.loop ? "active" : ""}" id="loopCurrent" aria-pressed="${!!state.loop}">${state.loop ? "取消循环" : "单段循环"}</button>
    ${state.variant === "chords" ? `<button class="button small secondary" id="resetTranspose" title="仅恢复谱面显示，原曲按原调播放">${state.transpose === 0 ? "原调" : "恢复原调"}</button>` : ""}
  </section>`;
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
    state.variant = "chords";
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
    // Only the most recent source switch may restore position and resume playback.
    audio.onloadedmetadata = () => {
      audio.currentTime = Math.min(position, Math.max(0, audio.duration - 0.01));
      audio.playbackRate = Number($("speedSelect").value);
      if (playing) audio.play().catch((error) => toast(error.message, true));
    };
  } else if (reset) audio.currentTime = 0;
  updatePlayerButtons();
}

function updatePlayerButtons() {
  $("playIcon").textContent = audio.paused ? "▶" : "Ⅱ";
  $("playButton").title = audio.paused ? "播放" : "暂停";
  $("loopButton").classList.toggle("active", !!state.loop);
  $("loopButton").title = state.loop ? "关闭单段循环" : "循环当前小节";
  $("loopCurrent")?.classList.toggle("active", !!state.loop);
  if ($("loopCurrent")) {
    $("loopCurrent").textContent = state.loop ? "取消循环" : "单段循环";
    $("loopCurrent").setAttribute("aria-pressed", String(!!state.loop));
  }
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
      $("rightHandMode").textContent = !item ? "右手提示" : kind ? `${SECTION_NAMES[kind]}${item.querySelector(".section-tab") ? " · A 拨弦" : ""}` : "弹唱 · B 扫弦";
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

let versionSearch;
function lyricsQuery() {
  return new URLSearchParams({
    title: $("lyricsTitle").value.trim(),
    artist: $("lyricsArtist").value.trim(),
  });
}
function resetLyricsSearch() {
  versionSearch?.abort();
  versionSearch = null;
  $("searchVersions").disabled = false;
  $("searchVersions").textContent = "在线查录音版本";
  $("versionResults").replaceChildren();
  $("versionResults").hidden = true;
  $("versionStatus").textContent = "输入部分歌名即可实时查版本，歌手用于排序。";
}

// 目录只有录音信息，正文按版本编号在切换时读取一次并缓存。
function onlineVersionItem(version) {
  const songId = state.song?.id;
  const label = () =>
    [version.artist, version.title, version.album].filter(Boolean).join(" · ");
  const item = {
    name: label(),
    version,
    file: "LRCLIB 在线歌词",
    text: "",
  };
  item.load = async () => {
    if (item.text) return item.text;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const body = await request(
        `/api/songs/${songId}/lyrics-versions/${version.id}`,
        { signal: controller.signal, cache: "no-store" },
      );
      if (!body?.text) throw new Error("这个版本没有可用的歌词正文");
      item.text = body.text;
      item.version = { ...version, ...body };
      item.name = label();
      return item.text;
    } catch (error) {
      if (controller.signal.aborted)
        throw new Error("读取歌词正文超时，请重试。");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  };
  return item;
}

async function openOnlineVersion(button, version) {
  if (!state.song) return;
  if (!button.comparison) button.comparison = onlineVersionItem(version);
  const item = button.comparison;
  const status = $("versionStatus");
  status.textContent = "正在读取歌词正文，并与当前歌词对照…";
  await startComparison(item.name, item.text, item.version, item);
  if (!item.text) {
    status.textContent = "歌词正文读取失败，请换一个版本再试。";
    return;
  }
  status.textContent = item.version.timed === false
    ? "这个版本只有纯文本歌词，已展开并按文本对齐；缺行的位置可直接改词，新增行需手动填写时间。"
    : `${item.version.sync || version.sync}歌词已读取，可在对照中逐行采纳。`;
}
function openLyricsEditor() {
  resetLyricsSearch();
  $("lyricsTitle").value = state.song.title.replace(/^\s*\d{1,3}[.、_\s-]+(?=\S)/, "");
  $("lyricsArtist").value = state.song.artist === "未知歌手" ? "" : state.song.artist || "";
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
  $("lyricsDialog").addEventListener("close", resetLyricsSearch);
  for (const field of [$("lyricsTitle"), $("lyricsArtist")]) {
    field.addEventListener("input", resetLyricsSearch);
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        $("searchVersions").click();
      }
    });
  }
  $("searchVersions").addEventListener("click", async () => {
    const song = state.song;
    const status = $("versionStatus");
    const results = $("versionResults");
    if (!$("lyricsTitle").value.trim()) {
      status.textContent = "请输入歌名或歌名中的几个字";
      $("lyricsTitle").focus();
      return;
    }
    $("searchVersions").disabled = true;
    $("searchVersions").textContent = "查询中…";
    versionSearch?.abort();
    const search = new AbortController();
    versionSearch = search;
    const timeout = setTimeout(() => search.abort(), 9500);
    status.textContent = "正在查询 LRCLIB…";
    results.replaceChildren();
    results.hidden = true;
    try {
      const versions = await request(`/api/songs/${song.id}/lyrics-versions?${lyricsQuery()}`, {signal: search.signal, cache: "no-store"});
      if (versionSearch !== search || state.song?.id !== song.id) return;
      if (!Array.isArray(versions)) throw new Error("版本数据异常");
      status.textContent = versions.length
        ? `在线查到 ${versions.length} 个录音版本，点一条读取歌词正文。`
        : "未找到版本，请调整歌名或歌手后再查。";
      for (const version of versions) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "recording-version";
        row.textContent = [version.artist, version.title, version.album,
          `${version.duration} 秒（差 ${version.delta} 秒）`, version.sync].filter(Boolean).join(" · ");
        if (Number.isInteger(version.id) && version.id > 0) {
          row.comparison = onlineVersionItem(version);
          row.addEventListener("click", () => openOnlineVersion(row, version));
        } else {
          row.disabled = true;
          row.title = "这个版本没有可读取的歌词正文";
        }
        results.append(row);
      }
      results.hidden = !versions.length;
      $("searchVersions").textContent = "在线查录音版本";
    } catch (error) {
      if (versionSearch !== search || !$("lyricsDialog").open) return;
      status.textContent = search.signal.aborted ? "在线查询超时，请重试。" : "在线版本查询失败，请重试。";
      $("searchVersions").textContent = "重试";
    } finally {
      clearTimeout(timeout);
      if (versionSearch === search) $("searchVersions").disabled = false;
    }
  });
  $("lyricsFile").addEventListener("change", async () => {
    const file = $("lyricsFile").files[0];
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
        : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
      const input = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if ($("lyricsDialog").open) startComparison(file.name, input);
      $("lyricsFile").value = "";
    } catch {
      toast("无法读取歌词文件，请将文件保存为 UTF-8 或带 BOM 的 UTF-16 后重试", true);
    }
  });
  $("lyricsForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const comparison = $("diffDialog").open;
    if (comparison) {
      $("applyDiff").disabled = true;
      $("diffDialog").inert = true;
    }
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
      if (comparison) $("diffDialog").close();
      $("lyricsDialog").close();
      renderSong();
      toast("歌词已保存");
    } catch (error) {
      if (comparison) {
        $("lyricsText").value = diffSession.original;
        $("diffStatus").textContent = error.message;
        $("applyDiff").disabled = false;
      } else toast(error.message, true);
    } finally {
      $("saveLyrics").disabled = false;
      $("diffDialog").inert = false;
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
  $("infoForm").onsubmit = async (event) => {
    event.preventDefault();
    const id = state.song.id;
    const submit = event.submitter;
    submit.disabled = true;
    try {
      const result = await jsonRequest('/api/songs/' + id, "PATCH", {
        title: $("infoTitle").value.trim(),
        artist: $("infoArtist").value.trim(),
      });
      mergeSong(result);
      $("infoDialog").close();
      if (state.song?.id === id) {
        $("playerTitle").textContent = result.title;
        $("playerSubtitle").textContent = result.artist + " · " + result.bpm + " BPM";
        render();
      }
    } catch (error) {
      toast(error.message, true);
    } finally {
      submit.disabled = false;
    }
  };
  const volume = $("volume");
  const volumeButton = $("volumeButton");
  let previousVolume = 1;
  function syncVolume() {
    const level = audio.muted ? 0 : audio.volume;
    if (level > 0) previousVolume = level;
    const percent = Math.round(level * 100) + "%";
    volume.value = String(level);
    volume.style.setProperty("--fill", percent);
    volume.setAttribute("aria-valuetext", percent);
    volumeButton.dataset.level = level === 0 ? "muted" : level < 0.5 ? "low" : "high";
    volumeButton.title = level ? "静音" : "恢复音量";
    volumeButton.setAttribute("aria-label", volumeButton.title);
  }
  volume.oninput = () => {
    audio.muted = false;
    audio.volume = Number(volume.value);
    syncVolume();
  };
  volumeButton.onclick = () => {
    volume.value = audio.volume && !audio.muted ? 0 : previousVolume;
    volume.oninput();
  };
  audio.addEventListener("volumechange", syncVolume);
  syncVolume();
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
  audio.addEventListener("error", () => {
    if (state.source === "demo" && audio.getAttribute("src")) {
      toast("示范加载失败，请再次点击示范重试", true);
      audio.removeAttribute("src");
    }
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
