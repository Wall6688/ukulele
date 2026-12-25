let diffSession;
let comparisonList = [];
const comparisonDrafts = new Map();

function registerComparison(button, text, version, file) {
  if (!text?.trim()) return;
  const item = {name: button.textContent, text, version, file};
  button.comparison = item;
  button.onclick = () => startComparison(item.name, text, version, item);
  if ($("diffDialog").open && diffSession?.id === state.song.id) {
    comparisonList.push(item);
    renderComparisonList();
  }
}

function versionLabel(version) {
  return [version.artist, version.title, version.album,
    version.duration ? version.duration + " 秒" : ""].filter(Boolean).join(" · ");
}

function renderComparisonList() {
  const index = comparisonList.indexOf(diffSession.item);
  const options = comparisonList.map((item, i) => {
    const source = item.version ? "录音版本" : "导入文件";
    return new Option(source + " · " + (item.version ? versionLabel(item.version) : item.name), String(i));
  });
  $("diffSelect").replaceChildren(...options);
  $("diffSelect").selectedIndex = index;
  $("diffCount").textContent = (index + 1) + " / " + options.length;
  $("prevVersion").disabled = index <= 0;
  $("nextVersion").disabled = index >= options.length - 1;
}

function switchComparison(index) {
  const item = comparisonList[index];
  if (!item || item === diffSession.item || $("diffDialog").inert) return;
  const current = diffSession;
  comparisonDrafts.set(current.item, {
    rows: current.rows,
    filter: $("onlyChanges").checked, scroll: $("diffRows").scrollTop,
  });
  startComparison(item.name, item.text, item.version, item);
}

$("diffSelect").onchange = event => switchComparison(event.target.selectedIndex);
$("prevVersion").onclick = () => switchComparison($("diffSelect").selectedIndex - 1);
$("nextVersion").onclick = () => switchComparison($("diffSelect").selectedIndex + 1);

function stampForDiff(start) {
  const ms = Math.round(start * 1000);
  return "[" + String(Math.floor(ms / 60000)).padStart(2, "0") + ":" +
    (ms % 60000 / 1000).toFixed(3).padStart(6, "0") + "]";
}

async function startComparison(name, text, version, item = {name, text, version}) {
  if (!$("diffDialog").open) {
    comparisonDrafts.clear();
    comparisonList = Array.from(document.querySelectorAll("#versionResults button"),
      button => button.comparison).filter(Boolean);
    if (!comparisonList.includes(item)) comparisonList.unshift(item);
    audio.pause();
    $("diffAudio").src = asset("original.mp3") + "?v=" + state.cacheVersion;
    $("diffDialog").showModal();
  }
  const draft = comparisonDrafts.get(item);
  const session = {original: $("lyricsText").value, id: state.song.id, rows: [], item};
  diffSession = session;
  renderComparisonList();
  $("diffRows").replaceChildren();
  $("diffDialog").scrollTop = 0;
  session.name = name;
  const title = version ? versionLabel(version) : name;
  const sourceText = () => (item.version
    ? "歌词来源：" + item.file +
      (item.version.timed === false ? " · 这个版本没有时间轴，按行沿用当前歌词时间" : "") +
      " · 可编辑"
    : "可编辑");
  for (const header of document.querySelectorAll(".diff-baseline"))
    header.textContent = session.original === (state.score.lyricsText || "") ? "当前生效歌词" : "当前编辑稿（未保存）";
  $("diffVersion").textContent = "选中的歌词：" + title;
  $("diffOrigin").textContent = sourceText();
  $("diffSourceName").textContent = $("diffVersion").textContent + " · " + sourceText();
  $("diffOriginal").textContent = session.original || "暂无同步歌词";
  $("diffTable").hidden = true;
  $("diffSource").hidden = false;
  $("diffLoading").querySelector("span").textContent = "正在加载歌词并对齐时间轴…";
  $("onlyChanges").checked = false;
  $("applyDiff").disabled = true;
  $("diffStatus").textContent = "";
  if (!text && item.load) {
    // Online versions are fetched on demand, so switching loads the body first.
    $("diffLoading").querySelector("span").textContent = "正在读取歌词正文…";
    $("diffStatus").textContent = "正在读取这个版本的歌词正文…";
    try {
      text = await item.load();
    } catch (error) {
      if (session !== diffSession) return;
      $("diffLoading").querySelector("span").textContent = "无法读取这个版本的歌词正文。";
      $("diffStatus").textContent = error.message;
      return;
    }
    if (session !== diffSession) return;
    session.name = item.name;
    $("diffVersion").textContent = "选中的歌词：" + versionLabel(item.version);
    $("diffOrigin").textContent = sourceText();
    $("diffSourceName").textContent = $("diffVersion").textContent + " · " + sourceText();
  }
  if (draft?.rows.length) {
    session.rows = draft.rows;
    $("diffRows").replaceChildren(...session.rows.map(row => row.el));
    $("diffSource").hidden = true;
    $("diffTable").hidden = false;
    $("onlyChanges").checked = draft.filter;
    $("diffRows").scrollTop = draft.scroll;
    return updateDiff();
  }
  return compareLyrics(text);
}

function updateDiff() {
  const rows = diffSession.rows;
  const changes = rows.filter(row => row.changed || row.selected).length;
  const adopted = rows.filter(row => row.el.classList.contains("adopted")).length;
  $("diffStatus").textContent = changes + " 处差异 · 已采纳 " + adopted + " 行 · 未采纳的行保留原稿";
  $("applyDiff").disabled = !adopted;
  $("onlyChanges").onchange();
}

// Long common subsequences expose several independent edits within a single line.
function paintChanges(before, after, original, incoming) {
  const a = Array.from(original), b = Array.from(incoming);
  const sameA = new Set(), sameB = new Set();
  if (original === incoming) {
    before.textContent = after.textContent = original;
    return;
  }
  if (a.length * b.length <= 40000 && a.length && b.length) {
    const lengths = Array.from({length: a.length + 1}, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        sameA.add(i++);
        sameB.add(j++);
      } else if (lengths[i + 1][j] > lengths[i][j + 1]) i++;
      else j++;
    }
  }
  function paint(cell, chars, same, tag) {
    cell.replaceChildren();
    let start = 0;
    while (start < chars.length) {
      let end = start + 1;
      while (end < chars.length && same.has(start) === same.has(end)) end++;
      const span = document.createElement(same.has(start) ? "span" : tag);
      span.textContent = chars.slice(start, end).join("");
      cell.append(span);
      start = end;
    }
  }
  paint(before, a, sameA, "del");
  paint(after, b, sameB, "ins");
}

const diffAudio = $("diffAudio");
function playDiffLine(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds >= state.song.duration) {
    $("diffStatus").textContent = "请检查该行的播放时间。";
    return;
  }
  diffAudio.currentTime = seconds;
  diffAudio.play().catch(error => {
    if (diffSession && error.name !== "AbortError") $("diffStatus").textContent = "原曲播放失败，请检查音频文件。";
  });
}

function diffRow([left, right], index) {
  const el = document.createElement("div");
  el.className = "diff-line";
  el.innerHTML = '<div class="diff-old"><small></small><div class="old-text"></div></div>' +
    '<div class="diff-new"><div class="diff-control"><button type="button" class="listen-line">▶</button><input class="diff-time" inputmode="decimal" />' +
    '<span class="diff-label"></span><button class="take-line"></button><button class="keep-time">只换词</button>' +
    '<button class="restore-line">还原</button></div><div class="diff-editor" role="textbox" contenteditable="plaintext-only"></div></div>';
  const oldTime = el.querySelector("small"), oldText = el.querySelector(".old-text");
  const time = el.querySelector("input"), editor = el.querySelector(".diff-editor");
  const accept = el.querySelector(".take-line"), label = el.querySelector(".diff-label");
  const stamp = line => line && Number.isFinite(line.start) ? stampForDiff(line.start).slice(1,-1) : "";
  oldTime.textContent = left ? stamp(left) : "—";
  time.setAttribute("aria-label", "第 " + (index + 1) + " 行时间");
  time.placeholder = "00:00.00";
  editor.setAttribute("aria-label", "第 " + (index + 1) + " 行歌词");
  const oldCell = el.querySelector(".diff-old");
  if (left) {
    oldCell.tabIndex = 0;
    oldCell.setAttribute("role", "button");
    oldCell.title = "从 " + stamp(left) + " 播放";
    oldCell.onclick = () => playDiffLine(left.start);
    oldCell.onkeydown = event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        oldCell.click();
      }
    };
  }
  const listen = el.querySelector(".listen-line");
  listen.setAttribute("aria-label", "从第 " + (index + 1) + " 行编辑时间播放");
  listen.onclick = () => {
    const parts = time.value.trim().match(/^(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)$/);
    playDiffLine(parts ? Number(parts[1]) * 60 + Number(parts[2]) : NaN);
  };
  const row = {el, left, right, editor, time};
  const original = left?.text || "", reference = right?.text || "";
  const different = (a, b) => a?.start !== b?.start || a?.end !== b?.end ||
    (a?.words || b?.words) && a?.raw !== b?.raw && a?.text === b?.text;
  row.read = () => editor.textContent.trim();
  row.changed = original !== reference || !!different(left, right);
  function refresh(paint = true) {
    const text = row.read();
    listen.hidden = !text || !time.value.trim();
    const timing = !!text && !!left && (time.value !== stamp(left) || row.source?.end !== left.end);
    row.selected = row.pending && (original !== text || (!!text && (time.value !== stamp(left) || !!different(row.source,left))));
    el.classList.toggle("different", original !== text || timing || row.selected);
    el.classList.toggle("adopted", row.selected);
    el.classList.toggle("time-change", timing);
    const edited = !!left && !!text && text !== (left.text || "");
    label.textContent = row.selected ? (text ? "待应用" : "待删除") :
      !left ? "新增" : !right ? (edited ? "改词" : "此版缺行") : original !== text ? "改词" : timing ? "时间变化" : "一致";
    accept.hidden = !row.selected && original === text && !timing && !different(row.source ?? left, left);
    accept.textContent = row.selected ? "撤销采纳" : !text ? "确认删除" : !left ? "新增此行" : "采纳";
    el.querySelector(".keep-time").hidden = !left || !right || reference === original || stamp(left) === stamp(right);
    el.querySelector(".restore-line").hidden =
      text === (right?.text ?? left?.text ?? "") && time.value === stamp(right || left);
    if (paint) paintChanges(oldText, editor, original, text);
  }
  row.set = (line, selected = false) => {
    row.pending = selected;
    row.source = line;
    time.value = stamp(line || right || left);
    // 这一版没有该行时，用原歌词预填，方便就地改字后沿用原时间。
    const seed = line || (line === null && right === null ? left : null);
    editor.textContent = seed?.text || "";
    refresh();
  };
  row.set(right);
  row.select = () => { row.pending = !row.selected; refresh(); };
  accept.onclick = () => { row.select(); updateDiff(); };
  el.querySelector(".keep-time").onclick = () => {
    row.set({...left, text: row.read(), raw: row.read(), words: undefined}, true);
    updateDiff();
  };
  el.querySelector(".restore-line").onclick = () => { row.set(right); updateDiff(); };
  time.oninput = editor.oninput = () => { row.pending = true; refresh(false); updateDiff(); };
  editor.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) event.preventDefault(); };
  editor.onblur = () => refresh();
  return row;
}


async function compareLyrics(candidate) {
  const session = diffSession;

  $("diffStatus").textContent = "正在对齐时间轴…";
  try {
    const pairs = await jsonRequest("/api/songs/" + session.id + "/lyrics-diff", "POST",
      {current: session.original, candidate});
    if (session !== diffSession) return;
    session.rows = pairs.map(diffRow);
    $("diffRows").replaceChildren(...session.rows.map(row => row.el));
    $("diffSource").hidden = true;
    $("diffTable").hidden = false;
    updateDiff();
  } catch (error) {
    if (session !== diffSession) return;
    $("diffSource").hidden = false;
    $("diffLoading").querySelector("span").textContent = "无法对齐，请检查所选版本的时间轴。";
    $("diffStatus").textContent = error.message;
  }
}

$("diffDialog").addEventListener("cancel", event => {
  if ($("diffDialog").inert) event.preventDefault();
});
$("diffDialog").addEventListener("close", () => {
  diffAudio.pause();
  diffAudio.removeAttribute("src");
  diffAudio.load();
  diffSession = null;
  comparisonList = [];
  comparisonDrafts.clear();
  $("diffSelect").replaceChildren();
  $("diffRows").replaceChildren();
  $("diffOriginal").textContent = "";
});
$("onlyChanges").onchange = () => {
  for (const row of diffSession.rows)
    row.el.hidden = $("onlyChanges").checked && !row.changed && !row.selected;
};
$("adoptAll").onclick = () => {
  for (const row of diffSession.rows) if (!row.selected && row.changed) row.select();
  updateDiff();
};
$("resetDiff").onclick = () => {
  for (const row of diffSession.rows) row.set(row.right);
  updateDiff();
};
$("applyDiff").onclick = () => {
  const lines = [], stamps = new Set();
  for (const row of diffSession.rows) {
    const source = row.selected ? row.source : row.left;
    const value = row.selected ? row.read() : row.left?.text;
    if (!value) continue;
    const time = row.selected ? row.time.value.trim() : stampForDiff(row.left.start).slice(1, -1);
    const body = value === source?.text && time === stampForDiff(source.start).slice(1, -1) ? source.raw : value;
    const raw = "[" + time + "]" + body;
    if (!raw) continue;
    const match = raw.match(/^\[(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)\](.+)$/);
    const ms = match && Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000);
    if (!match || ms >= state.song.duration * 1000 || stamps.has(ms)) {
      row.el.hidden = false;
      row.time.focus();
      $("diffStatus").textContent = "请检查此行时间戳的格式、重复时间或超出录音范围的问题。";
      return;
    }
    stamps.add(ms);
    lines.push({ms, raw, end: source?.end});
  }
  if (!lines.length) {
    $("diffStatus").textContent = "请至少保留一行歌词";
    return;
  }
  lines.sort((a,b) => a.ms - b.ms);
  const output = [];
  lines.forEach((line, index) => {
    output.push(line.raw);
    if (line.end && line.end * 1000 > line.ms && line.end * 1000 < (lines[index+1]?.ms ?? Infinity))
      output.push(stampForDiff(line.end));
  });
  $("lyricsText").value = output.join("\n");
  $("lyricsForm").requestSubmit();
};
