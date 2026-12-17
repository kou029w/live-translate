import { Y, WebrtcProvider, qrcode } from "./vendor/collab-deps.js";

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const DEFAULT_MODEL = "gemini-4-live-translate";
const INPUT_RATE = 16000;
const OUTPUT_RATE = 24000;
const CHUNK_SAMPLES = INPUT_RATE / 10; // 100ms
const MAX_LINES = 50;
const MIN_CHARS = 20; // これより短い文は次の文とまとめて 1 行にする
const MAX_CHARS = 160; // 文末が来なくても、これを超えたら区切りで改行する
const MAX_SOURCE = 80; // 原文は新しい方からこの字数だけ表示する
// 文末。英語などは後ろの空白か、チャンクの終わりまでを含める
const SENTENCE_END = /[.!?]+["'”’)\]]*(?:\s+|$)|[。！？]+[」』）]*/u;
const SENTENCE_ENDS = new RegExp(SENTENCE_END, "gu");
const BREAK = /[\s、，,]/gu;
const STORE = "live-translate";

const $ = (id) => document.getElementById(id);
const ui = {
  key: $("key"),
  remember: $("remember"),
  model: $("model"),
  target: $("target"),
  mic: $("mic"),
  speak: $("speak"),
  volume: $("volume"),
  volumeValue: $("volume-value"),
  settings: $("settings"),
  toggle: $("toggle"),
  project: $("project"),
  captions: $("captions"),
  shareDialog: $("share-dialog"),
  shareUrl: $("share-url"),
  copy: $("copy"),
  copyStatus: $("copy-status"),
  unshare: $("unshare"),
  qr: $("qr"),
  cornerQr: $("corner-qr"),
  collab: $("collab"),
  status: $("status"),
  level: $("level"),
};

const saved = JSON.parse(localStorage.getItem(STORE) ?? "{}");
ui.key.value = saved.key ?? "";
ui.remember.checked = Boolean(saved.key);
ui.model.value = saved.model ?? DEFAULT_MODEL;
ui.target.value = saved.target ?? "en";
ui.speak.checked = saved.speak ?? false;
ui.volume.value = saved.volume ?? 100;
// API キーが未設定なら、最初に設定を開いて見せる
if (!ui.key.value && !location.hash) ui.settings.showPopover();

function save() {
  localStorage.setItem(
    STORE,
    JSON.stringify({
      key: ui.remember.checked ? ui.key.value.trim() : undefined,
      model: ui.model.value.trim(),
      target: ui.target.value,
      speak: ui.speak.checked,
      volume: ui.volume.valueAsNumber,
      mic: ui.mic.value,
    }),
  );
}
for (const el of [
  ui.key,
  ui.remember,
  ui.model,
  ui.target,
  ui.speak,
  ui.volume,
  ui.mic,
])
  el.addEventListener("change", save);

function setStatus(text, state = "") {
  ui.status.textContent = text;
  ui.status.dataset.state = state;
}

async function listMics() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const current = ui.mic.value || saved.mic || "";
  ui.mic.replaceChildren(new Option("Default mic / 既定のマイク", ""));
  for (const d of devices.filter(
    (d) => d.kind === "audioinput" && d.deviceId,
  ))
    ui.mic.append(new Option(d.label || "Microphone", d.deviceId));
  ui.mic.value = [...ui.mic.options].some((o) => o.value === current)
    ? current
    : "";
}
listMics();
navigator.mediaDevices.addEventListener("devicechange", listMics);

// 字幕は Yjs の文書に置き、共有中は同じ部屋の全員と同期する
const doc = new Y.Doc();
const lines = doc.getArray("lines"); // Y.Map { target: Y.Text, source: Y.Text }
let line = null; // 自分が書き足している行

const append = (ytext, text) => text && ytext.insert(ytext.length, text);
// 差分だけを書き換え、他の人の同時編集を残す
function setText(ytext, next) {
  const prev = ytext.toString();
  let start = 0;
  let end = 0;
  while (start < prev.length && prev[start] === next[start]) start++;
  while (
    end < Math.min(prev.length, next.length) - start &&
    prev.at(-1 - end) === next.at(-1 - end)
  )
    end++;
  if (prev.length - start - end)
    ytext.delete(start, prev.length - start - end);
  if (next.length - start - end)
    ytext.insert(start, next.slice(start, next.length - end));
}

function currentLine() {
  if (line) return line;
  line = new Y.Map([
    ["target", new Y.Text()],
    ["source", new Y.Text()],
  ]);
  lines.push([line]);
  if (lines.length > MAX_LINES) lines.delete(0, lines.length - MAX_LINES);
  return line;
}
function endLine() {
  line = null;
}
// 原文は訳文より先に届くので、最後の文末より後ろを次の行へ持ち越す
function nextLine() {
  const source = line.get("source");
  const text = source.toString();
  const end = [...text.matchAll(SENTENCE_ENDS)].at(-1);
  const cut = end ? end.index + end[0].length : 0;
  setText(source, text.slice(0, cut).trimEnd());
  endLine();
  const carry = text.slice(cut).trim();
  if (carry) append(currentLine().get("source"), carry);
}
function addTarget(text) {
  while (text) {
    const target = currentLine().get("target");
    if (!target.length) text = text.trimStart();
    const end = SENTENCE_END.exec(text);
    if (end && target.length + end.index >= MIN_CHARS) {
      const cut = end.index + end[0].length;
      append(target, text.slice(0, cut).trimEnd());
      nextLine();
      text = text.slice(cut);
      continue;
    }
    append(target, text);
    splitLongLine(target);
    return;
  }
}
function splitLongLine(target) {
  const text = target.toString();
  if (text.length <= MAX_CHARS) return;
  const at =
    [...text.matchAll(BREAK)]
      .filter((m) => m.index >= MAX_CHARS / 2)
      .at(-1)?.index ?? MAX_CHARS;
  setText(target, text.slice(0, at + 1).trimEnd());
  nextLine();
  append(currentLine().get("target"), text.slice(at + 1).trimStart());
}
function addSource(text) {
  const source = currentLine().get("source");
  const all = source.toString() + text;
  if (all.length <= MAX_SOURCE) return append(source, text);
  const from = all.length - MAX_SOURCE;
  const at = [...all.matchAll(BREAK)].find((m) => m.index >= from);
  setText(source, all.slice(at ? at.index + 1 : from).trimStart());
}
function showCaptions(sc) {
  const target = sc.outputTranscription?.text;
  const source = sc.inputTranscription?.text;
  doc.transact(() => {
    if (source) addSource(source);
    if (target) addTarget(target);
    if (sc.turnComplete || sc.interrupted) endLine();
  });
}

const placeholder = ui.captions.querySelector(".placeholder");
const views = new WeakMap();
function view(map) {
  let p = views.get(map);
  if (!p) {
    p = document.createElement("p");
    p.className = "line";
    for (const key of ["target", "source"]) {
      const span = document.createElement("span");
      span.className = key;
      try {
        span.contentEditable = "plaintext-only";
      } catch {
        span.contentEditable = "true";
      }
      span.addEventListener("input", () =>
        doc.transact(() => setText(map.get(key), span.textContent)),
      );
      span.addEventListener("blur", render);
      p.append(span);
    }
    views.set(map, p);
  }
  for (const span of p.children) {
    const text = map.get(span.className).toString();
    if (span !== document.activeElement && span.textContent !== text)
      span.textContent = text;
  }
  return p;
}
function render() {
  const el = ui.captions;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  const wanted = lines.length ? lines.map(view) : [placeholder];
  for (const child of [...el.children])
    if (!wanted.includes(child)) child.remove();
  // 動かすとフォーカスが外れるので、位置の違う要素だけを動かす
  wanted.forEach((p, i) => {
    if (el.children[i] !== p) el.insertBefore(p, el.children[i] ?? null);
  });
  if (atBottom) el.scrollTop = el.scrollHeight;
}
let frame = 0;
lines.observeDeep(() => {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    render();
  });
});
ui.captions.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  event.target.blur();
});

// 部屋の秘密は URL の # にだけ置く。サーバーにはそのハッシュ値を部屋名として渡す
const ROOM = /^#([\w-]{22,})$/;
const server = new URL(
  document.querySelector('meta[name="collab-server"]').content || "/",
  location.href,
);
let provider = null;

const base64url = (bytes) =>
  bytes.toBase64({ alphabet: "base64url", omitPadding: true });

async function iceServers() {
  const res = await fetch(new URL("turn", server)).catch(() => null);
  const { iceServers = [] } = res?.ok ? await res.json() : {};
  return iceServers.length
    ? iceServers
    : [{ urls: "stun:stun.cloudflare.com:3478" }];
}
async function join(secret) {
  document.body.classList.add("shared");
  ui.shareUrl.value = location.href;
  drawQr(ui.qr, location.href);
  drawQr(ui.cornerQr, location.href);
  showPeers();
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`live-translate:${secret}`),
  );
  const room = base64url(new Uint8Array(hash));
  const signaling = new URL(`signal/${room}`, server);
  signaling.protocol = signaling.protocol.replace("http", "ws");
  provider = new WebrtcProvider(room, doc, {
    signaling: [signaling.href],
    password: secret,
    peerOpts: { config: { iceServers: await iceServers() } },
  });
  provider.awareness.on("change", showPeers);
  showPeers();
}
function leave() {
  provider?.destroy();
  provider = null;
  document.body.classList.remove("shared");
  history.replaceState(null, "", location.pathname);
}
function showPeers() {
  const n = provider?.awareness.getStates().size ?? 1;
  ui.collab.textContent = `Shared · ${n} / 共有中 · ${n} 人`;
}

function drawQr(svg, text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const bg = `M-4-4h${n + 8}v${n + 8}h-${n + 8}z`;
  let dark = "";
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++)
      if (qr.isDark(y, x)) dark += `M${x} ${y}h1v1h-1z`;
  const paths = [
    [bg, "#fff"],
    [dark, "#000"],
  ].map(([d, fill]) => {
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", fill);
    return path;
  });
  svg.setAttribute("viewBox", `-4 -4 ${n + 8} ${n + 8}`);
  svg.replaceChildren(...paths);
}

// 開閉は共有ボタンと閉じるボタンの command 属性に任せ、ここでは部屋の出入りだけを扱う
ui.shareDialog.addEventListener("command", (event) => {
  if (event.command !== "show-modal" || provider) return;
  const secret = base64url(crypto.getRandomValues(new Uint8Array(16)));
  history.replaceState(null, "", `#${secret}`);
  join(secret);
});
ui.unshare.addEventListener("click", leave);
addEventListener("hashchange", () => location.reload());
const secret = ROOM.exec(location.hash)?.[1];
if (secret) join(secret);

// closedby 非対応ブラウザー（Safari）向け
if (!("closedBy" in HTMLDialogElement.prototype)) {
  const outside = ({ clientX: x, clientY: y }) => {
    const r = ui.shareDialog.getBoundingClientRect();
    return x < r.left || x > r.right || y < r.top || y > r.bottom;
  };
  let pressedOutside = false;
  ui.shareDialog.addEventListener("pointerdown", (e) => {
    pressedOutside = outside(e);
  });
  ui.shareDialog.addEventListener("pointerup", (e) => {
    if (pressedOutside && outside(e)) ui.shareDialog.close();
  });
}

let copyTimer = 0;
ui.copy.addEventListener("click", async () => {
  const ok = await navigator.clipboard.writeText(ui.shareUrl.value).then(
    () => true,
    () => false,
  );
  clearTimeout(copyTimer);
  // 同じ文言が続くと VoiceOver が読まないので、空白を交互に付ける
  const pad = ui.copyStatus.dataset.pad === "" ? "\u00A0" : "";
  ui.copyStatus.dataset.pad = pad;
  ui.copyStatus.textContent =
    (ok ? "Copied / コピーした" : "Copy failed / コピーできなかった") +
    pad;
  copyTimer = setTimeout(() => (ui.copyStatus.textContent = ""), 2000);
});

// 16kHz 16bit PCM を 100ms ごとに送る
const workletSource = `
  class Capture extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ratio = sampleRate / ${INPUT_RATE};
      this.pos = 0;
      this.buf = new Int16Array(${CHUNK_SAMPLES});
      this.n = 0;
      this.peak = 0;
    }
    process(inputs) {
      const ch = inputs[0][0];
      if (!ch) return true;
      for (; this.pos < ch.length; this.pos += this.ratio) {
        const s = Math.max(-1, Math.min(1, ch[Math.floor(this.pos)]));
        this.peak = Math.max(this.peak, Math.abs(s));
        this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this.n === this.buf.length) {
          this.port.postMessage({ pcm: this.buf.buffer, peak: this.peak }, [this.buf.buffer]);
          this.buf = new Int16Array(${CHUNK_SAMPLES});
          this.n = 0;
          this.peak = 0;
        }
      }
      this.pos -= ch.length;
      return true;
    }
  }
  registerProcessor("capture", Capture);
`;

let player = null;
let gain = null;
let playAt = 0;
function showVolume() {
  const text = `${ui.volume.value}%`;
  ui.volumeValue.value = text;
  ui.volume.setAttribute("aria-valuetext", text);
  gain?.gain.setTargetAtTime(
    ui.volume.valueAsNumber / 100,
    player.currentTime,
    0.02,
  );
}
ui.volume.addEventListener("input", showVolume);
showVolume();
function play(base64) {
  if (!ui.speak.checked) return;
  if (!player) {
    player = new AudioContext({ sampleRate: OUTPUT_RATE });
    gain = player.createGain();
    gain.gain.value = ui.volume.valueAsNumber / 100;
    gain.connect(player.destination);
  }
  // 16bit リトルエンディアンの PCM
  const pcm = new DataView(Uint8Array.fromBase64(base64).buffer);
  const samples = pcm.byteLength >> 1;
  const audio = player.createBuffer(1, samples, OUTPUT_RATE);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < samples; i++) ch[i] = pcm.getInt16(i * 2, true) / 0x8000;
  const src = player.createBufferSource();
  src.buffer = audio;
  src.connect(gain);
  playAt = Math.max(playAt, player.currentTime);
  src.start(playAt);
  playAt += audio.duration;
}

let running = false;
let ws = null;
let ready = false;
let mic = null;
let ctx = null;
let retries = 0;
// 接続が切れてもハンドルで同じセッションを再開する
let resumeHandle = null;
let goingAway = false;

function connect() {
  const key = ui.key.value.trim();
  const model = ui.model.value.trim() || DEFAULT_MODEL;
  ready = false;
  goingAway = false;
  setStatus(resumeHandle ? "Resuming / 再開中" : "Connecting / 接続中");
  const socket = new WebSocket(
    `${ENDPOINT}?key=${encodeURIComponent(key)}`,
  );
  ws = socket;
  socket.addEventListener("open", () => {
    socket.send(
      JSON.stringify({
        setup: {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            translationConfig: { targetLanguageCode: ui.target.value },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
        },
      }),
    );
  });
  socket.addEventListener("message", async (event) => {
    if (socket !== ws) return;
    const data =
      event.data instanceof Blob ? await event.data.text() : event.data;
    const msg = JSON.parse(data);
    if (msg.setupComplete) {
      ready = true;
      retries = 0;
      setStatus("Translating / 翻訳中", "live");
    }
    const sc = msg.serverContent;
    if (sc) {
      showCaptions(sc);
      for (const part of sc.modelTurn?.parts ?? [])
        if (part.inlineData?.data) play(part.inlineData.data);
    }
    const update = msg.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle)
      resumeHandle = update.newHandle;
    if (msg.goAway && resumeHandle) {
      goingAway = true;
      socket.close();
    }
  });
  socket.addEventListener("close", (event) => {
    if (socket !== ws) return;
    ready = false;
    endLine();
    if (!running) return;
    if (goingAway) {
      connect();
      return;
    }
    // 1007 は設定の誤り。再接続しても直らない
    if (event.code === 1007 || retries >= 5) {
      stop(
        `Disconnected / 切断: ${event.code} ${event.reason || ""}`.trim(),
      );
      return;
    }
    retries++;
    setStatus(`Reconnecting / 再接続中 (${retries})`);
    setTimeout(() => running && connect(), 1000 * retries);
  });
}

async function start() {
  if (!ui.key.value.trim()) {
    if (!ui.settings.matches(":popover-open")) ui.settings.showPopover();
    ui.key.focus();
    setStatus("Enter an API key / API キーを入力する");
    return;
  }
  save();
  running = true;
  resumeHandle = null;
  showToggle();
  for (const el of [ui.key, ui.model, ui.target, ui.mic])
    el.disabled = true;
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: ui.mic.value ? { exact: ui.mic.value } : undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    listMics();
    ctx = new AudioContext();
    const url = URL.createObjectURL(
      new Blob([workletSource], { type: "text/javascript" }),
    );
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, "capture");
    node.port.onmessage = ({ data }) => {
      ui.level.value = data.peak;
      if (ready && ws?.readyState === WebSocket.OPEN)
        ws.send(
          JSON.stringify({
            realtimeInput: {
              audio: {
                data: new Uint8Array(data.pcm).toBase64(),
                mimeType: `audio/pcm;rate=${INPUT_RATE}`,
              },
            },
          }),
        );
    };
    ctx.createMediaStreamSource(mic).connect(node);
  } catch (error) {
    stop(`Microphone unavailable / マイクを使えない: ${error.message}`);
    return;
  }
  // マイクの準備ができてから接続する（無音のまま120秒で切断されるため）
  connect();
}

function stop(message = "Stopped / 停止中") {
  running = false;
  ready = false;
  ws?.close();
  ws = null;
  mic?.getTracks().forEach((t) => t.stop());
  mic = null;
  ctx?.close();
  ctx = null;
  ui.level.value = 0;
  showToggle();
  for (const el of [ui.key, ui.model, ui.target, ui.mic])
    el.disabled = false;
  setStatus(message);
}

// ● は止まっている間は開始、翻訳中（赤）は停止のボタン。
// 状態ではなく押したときの動作をラベルで伝えるので、aria-pressed は付けない
function showToggle() {
  const label = running ? "Stop / 停止" : "Start / 開始";
  ui.toggle.setAttribute("aria-label", label);
  ui.toggle.title = label;
  ui.toggle.dataset.running = running;
}
showToggle();
ui.toggle.addEventListener("click", () => (running ? stop() : start()));
ui.settings.addEventListener("submit", (event) => {
  event.preventDefault();
  ui.settings.hidePopover();
});

async function project() {
  document.body.classList.add("projecting");
  await document.documentElement.requestFullscreen?.().catch(() => {});
}
function unproject() {
  document.body.classList.remove("projecting");
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
ui.project.addEventListener("click", project);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.body.classList.remove("projecting");
  // 入力中や修飾キーつきのときは F を奪わない
  if (
    e.key.toLowerCase() !== "f" ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.isComposing ||
    e.target.closest?.("input, select, textarea, [contenteditable], dialog")
  )
    return;
  e.preventDefault();
  document.body.classList.contains("projecting") ? unproject() : project();
});
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement)
    document.body.classList.remove("projecting");
});
