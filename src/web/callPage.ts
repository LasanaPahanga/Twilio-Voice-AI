import type { Persona } from "../persona/persona.js";

/** The "Call Opal" web page: a 1947 switchboard you can ring from the browser. */

export interface CallPageOptions {
  persona: Persona;
  phoneNumber: string;
  browserCalling: boolean;
  maxCallMinutes: number;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function prettyNumber(e164: string): string {
  const m = e164.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : e164;
}

export function renderCallPage(o: CallPageOptions): string {
  const name = esc(o.persona.name);
  const first = esc(o.persona.name.split(" ")[0] ?? o.persona.name);
  const number = o.phoneNumber ? esc(prettyNumber(o.phoneNumber)) : "";
  const telHref = o.phoneNumber ? esc(o.phoneNumber) : "";
  const lamps = Array.from({ length: 10 }, (_, i) => {
    const line = i + 1;
    return `<span class="jack${line === 7 ? " seven" : ""}" aria-hidden="true"><i></i><b>${line}</b></span>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Call ${name} · Bellweather Telephone Exchange</title>
<meta name="description" content="Ring a 1947 switchboard operator from your browser and help her solve the mystery of line 7.">
<style>
  :root {
    --walnut: #24170f; --walnut-2: #3a2619; --paper: #f4ecd9; --paper-2: #e9dcc0;
    --ink: #2a2118; --ink-soft: #5c4a37; --brass: #b8893b; --brass-hi: #e2bd6d;
    --brass-lo: #7a5720; --lamp-red: #d2452f; --lamp-amber: #e8a33a; --lamp-green: #6fae5a;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background:
      radial-gradient(ellipse at 50% -10%, rgba(226,189,109,.18), transparent 60%),
      repeating-linear-gradient(92deg, rgba(0,0,0,.08) 0 2px, transparent 2px 9px),
      linear-gradient(180deg, var(--walnut-2), var(--walnut));
    color: var(--ink);
    font: 17px/1.55 Georgia, "Times New Roman", serif;
    display: grid; place-items: center; padding: 32px 16px;
  }
  main {
    width: min(640px, 100%);
    background: linear-gradient(180deg, var(--paper), var(--paper-2));
    border-radius: 6px;
    box-shadow: 0 0 0 6px var(--brass-lo), 0 0 0 8px var(--brass), 0 30px 60px rgba(0,0,0,.55);
    padding: 36px 40px 28px;
  }
  .kicker { font: 600 12px/1 "Courier New", monospace; letter-spacing: .22em; text-transform: uppercase; color: var(--ink-soft); text-align: center; }
  h1 { font-size: clamp(26px, 5vw, 34px); line-height: 1.15; margin: 10px 0 4px; text-align: center; font-weight: 700; letter-spacing: .01em; }
  .sub { text-align: center; font-style: italic; color: var(--ink-soft); margin: 0 0 22px; }
  .board {
    display: grid; grid-template-columns: repeat(10, 1fr); gap: 6px;
    background: var(--walnut); padding: 12px 12px 8px; border-radius: 4px;
    box-shadow: inset 0 2px 8px rgba(0,0,0,.6);
    margin-bottom: 22px;
  }
  .jack { display: grid; justify-items: center; gap: 4px; }
  .jack i { width: 14px; height: 14px; border-radius: 50%; background: #4a3526; box-shadow: inset 0 -2px 3px rgba(0,0,0,.6); }
  .jack b { font: 600 11px/1 "Courier New", monospace; color: var(--brass-hi); }
  .jack.seven i { background: var(--lamp-red); box-shadow: 0 0 10px var(--lamp-red); animation: blink 1.6s steps(2, start) infinite; }
  @keyframes blink { to { visibility: hidden; } }
  p.story { margin: 0 0 14px; }
  p.story em { color: var(--ink); }
  .call { display: grid; justify-items: center; gap: 14px; margin: 26px 0 8px; }
  .ring {
    width: 188px; height: 188px; border-radius: 50%; border: 0; cursor: pointer;
    background: radial-gradient(circle at 35% 30%, var(--brass-hi), var(--brass) 45%, var(--brass-lo));
    box-shadow: 0 0 0 6px #2b1d14, 0 10px 24px rgba(0,0,0,.45), inset 0 -6px 12px rgba(0,0,0,.3);
    color: #2b1d14; font: 700 19px/1.2 Georgia, serif; letter-spacing: .02em;
    transition: transform .12s ease, filter .2s ease;
  }
  .ring:hover:not(:disabled) { filter: brightness(1.06); }
  .ring:active:not(:disabled) { transform: scale(.97); }
  .ring:focus-visible, .small:focus-visible { outline: 3px solid #1f5fbf; outline-offset: 4px; }
  .ring:disabled { cursor: not-allowed; filter: grayscale(.7) brightness(.85); }
  .ring.live { background: radial-gradient(circle at 35% 30%, #f08a74, var(--lamp-red) 50%, #7d2414); color: #fff6ea; }
  .status { display: flex; align-items: center; gap: 10px; font: 15px/1.3 "Courier New", monospace; min-height: 22px; }
  .lamp { width: 12px; height: 12px; border-radius: 50%; background: #8a7a66; flex: none; }
  .lamp.amber { background: var(--lamp-amber); box-shadow: 0 0 8px var(--lamp-amber); }
  .lamp.green { background: var(--lamp-green); box-shadow: 0 0 8px var(--lamp-green); }
  .lamp.red { background: var(--lamp-red); box-shadow: 0 0 8px var(--lamp-red); }
  .controls { display: flex; gap: 10px; }
  .small {
    border: 1px solid var(--brass-lo); background: transparent; color: var(--ink);
    padding: 7px 16px; border-radius: 999px; font: 600 14px/1 Georgia, serif; cursor: pointer;
  }
  .small[aria-pressed="true"] { background: var(--ink); color: var(--paper); }
  .small[hidden] { display: none; }
  .dial { text-align: center; margin: 18px 0 0; }
  .dial a { color: var(--ink); font-weight: 700; text-decoration-color: var(--brass); text-underline-offset: 3px; }
  .note { margin: 22px 0 0; padding-top: 14px; border-top: 1px dashed var(--brass-lo); font-size: 13px; color: var(--ink-soft); text-align: center; }
  .error { color: #9c2a17; font-size: 14px; text-align: center; min-height: 1em; margin: 0; }
  @media (max-width: 480px) { main { padding: 26px 20px 22px; } .ring { width: 160px; height: 160px; font-size: 17px; } }
  @media (prefers-reduced-motion: reduce) { .jack.seven i { animation: none; } .ring { transition: none; } }
</style>
</head>
<body>
<main>
  <div class="kicker">Halloway Falls · Night desk · October 1947</div>
  <h1>Bellweather Telephone Exchange</h1>
  <p class="sub">${name}, night operator, at your service</p>

  <div class="board" role="img" aria-label="A switchboard. Line 7 is blinking.">${lamps}</div>

  <p class="story">Somehow your call has crossed wires with 1947. On the other end is <em>${first}</em>, who runs the night switchboard in a small mill town. She's curious about your strange future world.</p>
  <p class="story">She's also worried. Every night at 11:47, <em>line 7</em> lights up. It's wired to a house that burned down last winter. Earn her trust and she might tell you more. ${first} remembers callers, so call back and the story continues.</p>

  <div class="call">
    <button id="ring" class="ring" ${o.browserCalling ? "" : "disabled"}>Ring the<br>Exchange</button>
    <div class="status" role="status" aria-live="polite"><span id="lamp" class="lamp"></span><span id="status">${o.browserCalling ? "Line idle. Lift the receiver when you're ready." : "Browser calling isn't set up here. Dial the number below."}</span></div>
    <div class="controls">
      <button id="mute" class="small" aria-pressed="false" hidden>Mute</button>
    </div>
    <p id="error" class="error"></p>
  </div>

  ${number ? `<p class="dial">Prefer a real telephone? Dial <a href="tel:${telHref}">${number}</a></p>` : ""}

  <p class="note">Uses your microphone. Calls end after ${o.maxCallMinutes} minutes. Your browser keeps an anonymous caller ID so ${first} remembers you.<br>Powered by Twilio Agent Connect, ConversationRelay and Claude.</p>
</main>

${
  o.browserCalling
    ? `<script src="/voice-sdk.js"></script>
<script>
(() => {
  const ringBtn = document.getElementById("ring");
  const muteBtn = document.getElementById("mute");
  const statusEl = document.getElementById("status");
  const lampEl = document.getElementById("lamp");
  const errorEl = document.getElementById("error");
  const ID_KEY = "opal-caller-id";
  let device = null, call = null, timer = null, startedAt = 0;

  const setStatus = (text, lamp) => { statusEl.textContent = text; lampEl.className = "lamp" + (lamp ? " " + lamp : ""); };
  const fmt = (ms) => { const s = Math.floor(ms / 1000); return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); };

  function reset(message) {
    clearInterval(timer); timer = null;
    if (device) { try { device.destroy(); } catch {} device = null; }
    call = null;
    ringBtn.disabled = false; ringBtn.classList.remove("live"); ringBtn.innerHTML = "Ring the<br>Exchange";
    muteBtn.hidden = true; muteBtn.setAttribute("aria-pressed", "false"); muteBtn.textContent = "Mute";
    setStatus(message || "Line idle. Lift the receiver when you're ready.", "");
  }

  async function fetchToken() {
    const res = await fetch("/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identity: localStorage.getItem(ID_KEY) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't get a line. Please try again.");
    localStorage.setItem(ID_KEY, data.identity);
    return data.token;
  }

  async function ring() {
    errorEl.textContent = "";
    ringBtn.disabled = true;
    setStatus("Requesting a line…", "amber");
    try {
      const token = await fetchToken();
      device = new Twilio.Device(token, { logLevel: "error", codecPreferences: ["opus", "pcmu"] });
      device.on("error", (e) => { errorEl.textContent = e.message || "Line trouble."; });
      setStatus("Ringing the exchange…", "amber");
      call = await device.connect();
      call.on("accept", () => {
        startedAt = Date.now();
        ringBtn.disabled = false; ringBtn.classList.add("live"); ringBtn.innerHTML = "Hang up";
        muteBtn.hidden = false;
        setStatus("On the line with ${first} · 00:00", "green");
        timer = setInterval(() => setStatus("On the line with ${first} · " + fmt(Date.now() - startedAt), "green"), 1000);
      });
      call.on("disconnect", () => reset("Call ended. ${first} will remember you."));
      call.on("cancel", () => reset());
      call.on("reject", () => reset("The exchange is busy. Try again in a few minutes."));
      call.on("error", (e) => { errorEl.textContent = e.message || "Line trouble."; });
    } catch (e) {
      const denied = e && (e.name === "NotAllowedError" || /permission/i.test(e.message || ""));
      reset();
      errorEl.textContent = denied ? "Microphone access was blocked. Allow it in your browser and try again." : (e.message || "Couldn't connect.");
      setStatus("Line idle.", "red");
    }
  }

  ringBtn.addEventListener("click", () => { if (call) { call.disconnect(); } else { ring(); } });
  muteBtn.addEventListener("click", () => {
    if (!call) return;
    const muted = !call.isMuted();
    call.mute(muted);
    muteBtn.setAttribute("aria-pressed", String(muted));
    muteBtn.textContent = muted ? "Unmute" : "Mute";
  });
  window.addEventListener("beforeunload", () => { if (call) call.disconnect(); });
})();
</script>`
    : ""
}
</body>
</html>`;
}
